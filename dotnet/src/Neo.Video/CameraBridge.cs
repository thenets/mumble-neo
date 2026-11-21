// Neo.Core's ILiveCamera over the shared pieces: the platform's cameras
// (ICameraDevices), a codec (libvpx by default), the send loop
// (CameraSender) and the viewers (CameraReceiver). LiveEngine drives it;
// Neo.Live's LiveStack builds it next to the libneo client:
//
//   var bridge = new CameraBridge(client, platformCameras);   // null: receive only
//   new LiveEngineOptions { Camera = bridge }
//   ClientConfig.camera = bridge.Support.Decode               // camera-v1 in Hello
//
// The pictures (decoded cameras, and the capture as the local preview under
// CameraFrames.Self, mirrored) go to the sink the shell sets
// (IEngine.SetCameraSink).

using Neo.Core;
using Neo.Native;

namespace Neo.Video;

public sealed class CameraBridge : ILiveCamera, ICameraFrameSink
{
    private readonly INeoCore _core;
    private readonly ICameraDevices? _devices;
    private readonly IVideoCodecFactory _codecs;
    private readonly CameraSender _sender;
    private readonly CameraReceiver _receiver;
    private readonly Lock _lock = new();
    private ICameraSource? _source;
    private volatile ICameraFrameSink? _sink;
    private bool _disposed;

    /// <param name="core">The libneo client (its camera receiver is set to this bridge's).</param>
    /// <param name="devices">The platform's cameras; null: this client only receives.</param>
    /// <param name="codecs">The VP9 codec (default: libvpx through neovpx).</param>
    public CameraBridge(INeoCore core, ICameraDevices? devices, IVideoCodecFactory? codecs = null)
    {
        _core = core;
        _devices = devices;
        _codecs = codecs ?? new VpxCodecFactory();
        _sender = new CameraSender(core, _codecs, PreviewFrame);
        _sender.Lost += message => Lost?.Invoke(message);
        _receiver = new CameraReceiver(core, _codecs) { Sink = this };
        core.SetCameraReceiver(_receiver);
    }

    /// <summary>The device stopped by itself (unplugged): the engine turns the camera off with this message.</summary>
    public event Action<string>? Lost;

    public CameraSender Sender => _sender;
    public CameraReceiver Receiver => _receiver;

    /// <summary>The open device, if any.</summary>
    public ICameraSource? Source
    {
        get
        {
            lock (_lock) return _source;
        }
    }

    public CameraSupport Support => !_codecs.Available
        ? new CameraSupport(false, false, _codecs.Reason ?? "No VP9 codec")
        : _devices is null
            ? new CameraSupport(false, true, "This computer has no camera support yet")
            : new CameraSupport(true, true);

    public int TemporalLayers => _codecs.TemporalLayers;

    /// <summary>The platform's cameras, for the settings' list (empty without camera support).</summary>
    public IReadOnlyList<CameraDeviceInfo> Devices() => _devices?.List() ?? [];

    public async Task<CameraCapture> OpenAsync(string device, CameraQuality quality)
    {
        if (_devices is null || !_codecs.Available) throw new CameraException(Support.Reason ?? "No camera support.");
        var (w, h, fps) = quality.Capture();
        // Opening may block on the device or a permission prompt.
        var source = await Task.Run(() => _devices.Open(device, w, h, fps)).ConfigureAwait(false);
        ICameraSource? old;
        lock (_lock)
        {
            if (_disposed)
            {
                source.Dispose();
                throw new CameraException("The camera was turned off.");
            }
            old = _source;
            _source = source;
        }
        if (old is not null)
        {
            old.Stop();
            old.Dispose();
        }
        _sender.ResetEncoders();
        source.Start(_sender);
        return new CameraCapture(source.Width, source.Height, source.Fps, source.DeviceId);
    }

    public void Close()
    {
        ICameraSource? old;
        lock (_lock)
        {
            old = _source;
            _source = null;
        }
        if (old is not null)
        {
            old.Stop();
            old.Dispose();
        }
        _sender.ResetEncoders();
        _sink?.CameraEnded(CameraFrames.Self);
    }

    public void Viewer(uint session, bool ended) => _receiver.Viewer(session, ended);

    public void ResetViewers() => _receiver.ResetAll();

    public void SetSink(ICameraFrameSink? sink) => _sink = sink;

    private void PreviewFrame(VideoFrame frame)
    {
        if (Source is null || _sink is not { } sink)
        {
            frame.Dispose();
            return;
        }
        sink.CameraFrame(CameraFrames.Self, frame);
    }

    // ICameraFrameSink: the receiver's pictures, passed on to the shell's sink.

    void ICameraFrameSink.CameraFrame(uint session, VideoFrame frame)
    {
        if (_sink is { } s) s.CameraFrame(session, frame);
        else frame.Dispose();
    }

    void ICameraFrameSink.CameraEnded(uint session) => _sink?.CameraEnded(session);

    public void Dispose()
    {
        lock (_lock) _disposed = true;
        Close();
        _core.SetCameraReceiver(null);
        _receiver.Dispose();
        _sender.Dispose();
    }
}
