// The send loop of docs/libneo.md, "Sending", between a camera source and
// libneo: every captured frame is copied (and converted to I420), the local
// preview gets a copy, and an encode thread takes the newest frame and asks
// the core what to do with it:
//
//   tok = neo_camera_frame(capture_mono_ns, &order)
//   tok > 0: for each layer that encodes, scale to its size, encode (a
//            keyframe when ordered) and neo_camera_submit the output with its
//            flags and temporal id
//   a new config_gen: reconfigure each encoder's bitrate and frame rate
//   a layer's size (or the temporal layers) changed: recreate its encoder
//
// The encode thread never blocks the capture thread: a frame that arrives
// while one is being encoded replaces the one waiting (the core paces and
// skips frames anyway).

using Neo.Core;
using Neo.Native;

namespace Neo.Video;

/// <summary>What the send loop did, for tests and diagnostics.</summary>
public sealed record CameraSenderStats(
    long FramesIn, long FramesTaken, long Encoded, long Keyframes, long Skipped, long Failed, long Submitted, long Refused, long Rejected,
    double EncodeMsAverage);

public sealed class CameraSender : ICameraFrameHandler, IDisposable
{
    private readonly INeoCore _core;
    private readonly IVideoCodecFactory _codecs;
    private readonly Lock _lock = new();
    private readonly AutoResetEvent _wake = new(false);
    private readonly Thread _thread;
    private readonly IVideoEncoder?[] _encoders = new IVideoEncoder?[LibNeo.CameraMaxLayers];
    private readonly VideoFrame?[] _scaled = new VideoFrame?[LibNeo.CameraMaxLayers];
    private VideoFrame? _pending;
    private ulong _pendingNs;
    private VideoFrame? _free;
    private volatile bool _stopping;
    private volatile bool _resetEncoders;
    private uint _configGen = uint.MaxValue;
    private long _lastPreviewNs;

    private long _in, _taken, _encoded, _keys, _skipped, _failed, _submitted, _refused, _rejected;
    private double _encodeMsTotal;

    /// <param name="preview">Gets a copy of the capture for the local preview (the receiver owns it), at most previewFps a second.</param>
    public CameraSender(INeoCore core, IVideoCodecFactory codecs, Action<VideoFrame>? preview = null, int previewFps = 15)
    {
        _core = core;
        _codecs = codecs;
        Preview = preview;
        PreviewFps = previewFps;
        _thread = new Thread(Run) { IsBackground = true, Name = "neo-camera-encode" };
        _thread.Start();
    }

    public Action<VideoFrame>? Preview { get; set; }
    public int PreviewFps { get; set; }

    /// <summary>The source stopped by itself.</summary>
    public event Action<string>? Lost;

    public CameraSenderStats Stats
    {
        get
        {
            lock (_lock)
            {
                return new CameraSenderStats(_in, _taken, _encoded, _keys, _skipped, _failed, _submitted, _refused, _rejected,
                    _encoded == 0 ? 0 : _encodeMsTotal / _encoded);
            }
        }
    }

    // capture thread

    public void OnCameraFrame(in RawCameraFrame frame)
    {
        if (_stopping || frame.Width <= 0 || frame.Height <= 0) return;
        var now = frame.CaptureMonoNs != 0 ? frame.CaptureMonoNs : MonoClock.NowNs;
        lock (_lock)
        {
            _in++;
            var f = _pending;
            if (f is null)
            {
                f = _free;
                _free = null;
            }
            if (f is not null && (f.Width != frame.Width || f.Height != frame.Height))
            {
                f.Dispose();
                f = null;
            }
            f ??= new VideoFrame(frame.Width, frame.Height);
            Pixels.ToI420(frame, f);
            _pending = f;
            _pendingNs = now;
        }
        _wake.Set();
        if (Preview is { } preview && PreviewFps > 0 && now - (ulong)Interlocked.Read(ref _lastPreviewNs) >= 1_000_000_000UL / (ulong)PreviewFps)
        {
            Interlocked.Exchange(ref _lastPreviewNs, (long)now);
            var copy = new VideoFrame(frame.Width, frame.Height) { Mirrored = true };
            Pixels.ToI420(frame, copy);
            try
            {
                preview(copy);
            }
            catch
            {
                copy.Dispose();
            }
        }
    }

    public void OnCameraLost(string message) => Lost?.Invoke(message);

    /// <summary>Drop the encoders (a camera stopped or restarted with another capture); the next order recreates them.</summary>
    public void ResetEncoders()
    {
        _resetEncoders = true;
        lock (_lock)
        {
            _pending?.Dispose();
            _pending = null;
        }
        _wake.Set();
    }

    // encode thread

    private void Run()
    {
        while (true)
        {
            _wake.WaitOne();
            if (_stopping) break;
            if (_resetEncoders)
            {
                _resetEncoders = false;
                DisposeEncoders();
            }
            VideoFrame? f;
            ulong ns;
            lock (_lock)
            {
                f = _pending;
                ns = _pendingNs;
                _pending = null;
            }
            if (f is null) continue;
            try
            {
                Process(f, ns);
            }
            catch
            {
                // One bad frame never stops the loop.
            }
            lock (_lock)
            {
                if (_free is null && !_stopping) _free = f;
                else f.Dispose();
            }
        }
        DisposeEncoders();
    }

    private void Process(VideoFrame frame, ulong captureNs)
    {
        var tok = _core.CameraFrame(captureNs, out var order);
        if (tok < 0)
        {
            // Off: nothing to keep.
            DisposeEncoders();
            return;
        }
        if (order.ConfigGen != _configGen)
        {
            _configGen = order.ConfigGen;
            for (var i = 0; i < order.LayerCount; i++)
            {
                var l = order.Layer(i);
                if (_encoders[i] is { } e && e.Config.Width == l.Width && e.Config.Height == l.Height) e.Reconfigure(l.Bitrate, order.Fps);
            }
        }
        if (tok == 0) return;
        lock (_lock) _taken++;
        var ptsUs = (long)(captureNs / 1000);
        for (var i = 0; i < order.LayerCount; i++)
        {
            var l = order.Layer(i);
            if (!l.Encode || l.Paused || l.Width <= 0 || l.Height <= 0) continue;
            var enc = Encoder(i, l, order);
            if (enc is null)
            {
                Submit((uint)tok, i, LibNeo.CameraFailed, 0, default);
                continue;
            }
            var input = Scaled(i, frame, l.Width, l.Height);
            var started = System.Diagnostics.Stopwatch.GetTimestamp();
            var r = enc.Encode(input, ptsUs, l.Keyframe);
            var ms = System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds;
            switch (r.Status)
            {
                case EncodeStatus.Encoded:
                    lock (_lock)
                    {
                        _encoded++;
                        _encodeMsTotal += ms;
                        if (r.Keyframe) _keys++;
                    }
                    Submit((uint)tok, i, r.Keyframe ? LibNeo.CameraKeyframe : (byte)0, (byte)r.Temporal, r.Data);
                    break;
                case EncodeStatus.Skipped:
                    lock (_lock) _skipped++;
                    Submit((uint)tok, i, LibNeo.CameraSkipped, 0, default);
                    break;
                default:
                    lock (_lock) _failed++;
                    _encoders[i]?.Dispose();
                    _encoders[i] = null;
                    Submit((uint)tok, i, LibNeo.CameraFailed, 0, default);
                    break;
            }
        }
    }

    private void Submit(uint token, int layer, byte flags, byte temporal, ReadOnlySpan<byte> data)
    {
        var rc = _core.CameraSubmit(token, layer, flags, temporal, data);
        lock (_lock)
        {
            if (rc == LibNeo.Ok) _submitted++;
            else if (rc == LibNeo.EInval) _rejected++;
            else _refused++;
        }
    }

    private IVideoEncoder? Encoder(int i, CameraLayerOrder l, CameraOrder order)
    {
        var e = _encoders[i];
        var temporal = Math.Max(1, order.TemporalLayers);
        if (e is not null && (e.Config.Width != l.Width || e.Config.Height != l.Height || e.Config.TemporalLayers != temporal))
        {
            e.Dispose();
            e = _encoders[i] = null;
        }
        if (e is not null) return e;
        try
        {
            e = _codecs.CreateEncoder(new VideoEncoderConfig(l.Width, l.Height, Math.Max(1, order.Fps), l.Bitrate, temporal));
        }
        catch (Exception)
        {
            return null;
        }
        return _encoders[i] = e;
    }

    private VideoFrame Scaled(int i, VideoFrame src, int w, int h)
    {
        if (src.Width == w && src.Height == h) return src;
        var dst = _scaled[i];
        if (dst is null || dst.Width != w || dst.Height != h)
        {
            dst?.Dispose();
            dst = _scaled[i] = new VideoFrame(w, h);
        }
        Pixels.Scale(src, dst);
        return dst;
    }

    private void DisposeEncoders()
    {
        for (var i = 0; i < _encoders.Length; i++)
        {
            _encoders[i]?.Dispose();
            _encoders[i] = null;
            _scaled[i]?.Dispose();
            _scaled[i] = null;
        }
        _configGen = uint.MaxValue;
    }

    public void Dispose()
    {
        if (_stopping) return;
        _stopping = true;
        _wake.Set();
        if (Thread.CurrentThread != _thread) _thread.Join();
        lock (_lock)
        {
            _pending?.Dispose();
            _pending = null;
            _free?.Dispose();
            _free = null;
        }
        _wake.Dispose();
    }
}
