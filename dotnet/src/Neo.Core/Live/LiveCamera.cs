// The camera side of the live engine, as ILiveAudio is its audio side: the
// device, the VP9 encoders and decoders, and the frames between them and
// libneo. LiveEngine drives the protocol half (CameraStart / CameraStop /
// the wanted set / CAMERA events); an ILiveCamera does the media half.
// Neo.Video's CameraBridge is the real one (an ICameraSource from the
// platform, libvpx, the send loop on neo_camera_frame / neo_camera_submit,
// one decoder per watched sender); NoLiveCamera is a build without one.

namespace Neo.Core;

/// <summary>The capture a camera device opened: its size (in its orientation) and frame rate.</summary>
public sealed record CameraCapture(int Width, int Height, int Fps, string Device = "");

/// <summary>A camera could not be opened or run; the message is for the user.</summary>
public sealed class CameraException : Exception
{
    public CameraException() { }

    public CameraException(string message) : base(message) { }

    public CameraException(string message, Exception inner) : base(message, inner) { }
}

public interface ILiveCamera : IDisposable
{
    /// <summary>What the device and codec side can do (without camera-v1 from the core, the engine says None).</summary>
    CameraSupport Support { get; }

    /// <summary>The encoder's temporal layers (3: VP9 L1T3, 1: one layer), for CameraStartOptions.</summary>
    int TemporalLayers { get; }

    /// <summary>
    /// Open a device ("" = the default; while one is open, switch to it) at the
    /// preset's capture, and start feeding the core's send loop. Throws
    /// <see cref="CameraException"/> with a message for the user.
    /// </summary>
    Task<CameraCapture> OpenAsync(string device, CameraQuality quality);

    /// <summary>Release the device and the encoders (every CAMERA stopped, and on a stop). Idempotent.</summary>
    void Close();

    /// <summary>A watched camera's viewer started or changed (ended false), or ended: set up or free its decoder.</summary>
    void Viewer(uint session, bool ended);

    /// <summary>Every viewer ends (the connection is gone without viewer events).</summary>
    void ResetViewers();

    /// <summary>Where the pictures go: decoded cameras and the local preview.</summary>
    void SetSink(ICameraFrameSink? sink);

    /// <summary>The device stopped by itself (unplugged, taken by another app), from any thread; the message is for the user.</summary>
    event Action<string>? Lost;
}

/// <summary>A build without camera video.</summary>
public sealed class NoLiveCamera : ILiveCamera
{
    public static readonly NoLiveCamera Instance = new();

    public CameraSupport Support => CameraSupport.None;
    public int TemporalLayers => 1;

    public Task<CameraCapture> OpenAsync(string device, CameraQuality quality) =>
        Task.FromException<CameraCapture>(new CameraException("Camera video is not available in this build."));

    public void Close() { }
    public void Viewer(uint session, bool ended) { }
    public void ResetViewers() { }
    public void SetSink(ICameraFrameSink? sink) { }
    public void Dispose() { }

    public event Action<string>? Lost
    {
        add { }
        remove { }
    }
}
