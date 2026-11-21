// The viewer side of docs/libneo.md, "Watching": on_camera_frame hands each
// watched sender's frames over on one libneo thread per sender, which must
// not block. Each sender gets a pipe: a bounded queue of copied frames and a
// worker that decodes them (one VP9 decoder per sender), waits for each
// picture's present_mono_ns, and gives it to the frame sink.
//
//   reset frame       flush the decoder and what is queued
//   decode error      reset the decoder, neo_camera_decoder_reset (the core
//                     gives the GOP up and resumes at the next keyframe)
//   queue overflow    the same: drop what is queued, reset, ask for a keyframe
//   viewer ended      free the decoder; the sink's CameraEnded clears the tile

using System.Buffers;
using System.Collections.Concurrent;
using Neo.Core;
using Neo.Native;

namespace Neo.Video;

/// <summary>Per-sender counters, for tests and diagnostics.</summary>
public sealed record CameraViewerCounters(long Received, long Decoded, long Presented, long DecodeErrors, long Resets, long Overflows);

public sealed class CameraReceiver : ICoreCameraReceiver, IDisposable
{
    /// <summary>Frames queued per sender before the queue is given up (libneo keeps its own 64).</summary>
    public const int QueueLimit = 16;

    /// <summary>The longest wait for a present time (a later one is shown at once).</summary>
    public static readonly TimeSpan MaxPresentWait = TimeSpan.FromMilliseconds(500);

    private readonly INeoCore _core;
    private readonly IVideoCodecFactory _codecs;
    private readonly ConcurrentDictionary<uint, Pipe> _pipes = new();
    private volatile ICameraFrameSink? _sink;
    private volatile bool _disposed;

    public CameraReceiver(INeoCore core, IVideoCodecFactory codecs)
    {
        _core = core;
        _codecs = codecs;
    }

    public ICameraFrameSink? Sink { get => _sink; set => _sink = value; }

    /// <summary>Wait for present_mono_ns before handing a picture over (tests turn it off).</summary>
    public bool Pace { get; init; } = true;

    /// <summary>The senders with a decoder now.</summary>
    public IReadOnlyCollection<uint> Senders => [.. _pipes.Keys];

    public CameraViewerCounters? Counters(uint session) => _pipes.TryGetValue(session, out var p) ? p.Counters : null;

    // libneo's threads

    public void CoreCameraFrame(in CoreVideoFrame frame)
    {
        if (_disposed) return;
        var pipe = _pipes.GetOrAdd(frame.Sender, s => new Pipe(this, s));
        pipe.Enqueue(frame);
    }

    // the engine's thread (ILiveCamera)

    /// <summary>A viewer started (a decoder is made with the first frame) or ended (freed; the tile is cleared).</summary>
    public void Viewer(uint session, bool ended)
    {
        if (!ended) return;
        if (_pipes.TryRemove(session, out var p)) p.Stop();
        _sink?.CameraEnded(session);
    }

    /// <summary>Every viewer ends.</summary>
    public void ResetAll()
    {
        foreach (var s in _pipes.Keys.ToList()) Viewer(s, true);
    }

    public void Dispose()
    {
        _disposed = true;
        foreach (var p in _pipes.Values) p.Stop();
        _pipes.Clear();
    }

    private sealed class Pipe
    {
        private readonly CameraReceiver _owner;
        private readonly uint _session;
        private readonly Queue<Packet> _queue = new();
        private readonly Lock _lock = new();
        private readonly SemaphoreSlim _ready = new(0);
        private readonly CancellationTokenSource _stop = new();
        private long _received, _decoded, _presented, _errors, _resets, _overflows;

        public Pipe(CameraReceiver owner, uint session)
        {
            _owner = owner;
            _session = session;
            var t = new Thread(Run) { IsBackground = true, Name = $"neo-camera-view-{session}" };
            t.Start();
        }

        public CameraViewerCounters Counters
        {
            get
            {
                lock (_lock) return new CameraViewerCounters(_received, _decoded, _presented, _errors, _resets, _overflows);
            }
        }

        public void Enqueue(in CoreVideoFrame f)
        {
            var overflow = false;
            lock (_lock)
            {
                _received++;
                if (f.Reset)
                {
                    DropQueued();
                    _queue.Enqueue(Packet.ResetPacket);
                }
                else if (_queue.Count >= QueueLimit)
                {
                    // Behind: give the GOP up, start again at a keyframe.
                    DropQueued();
                    _queue.Enqueue(Packet.ResetPacket);
                    _overflows++;
                    overflow = true;
                }
                else
                {
                    var buf = ArrayPool<byte>.Shared.Rent(Math.Max(1, f.Data.Length));
                    f.Data.CopyTo(buf);
                    _queue.Enqueue(new Packet(buf, f.Data.Length, f.Keyframe, f.PresentMonoNs, f.TimestampUs));
                }
            }
            _ready.Release();
            if (overflow) _owner._core.CameraDecoderReset(_session);
        }

        private void DropQueued()
        {
            while (_queue.TryDequeue(out var p)) p.Return();
        }

        public void Stop()
        {
            _stop.Cancel();
            _ready.Release();
        }

        private void Run()
        {
            IVideoDecoder? decoder = null;
            var waitKey = true;
            try
            {
                while (!_stop.IsCancellationRequested)
                {
                    _ready.Wait();
                    if (_stop.IsCancellationRequested) break;
                    Packet p;
                    lock (_lock)
                    {
                        if (!_queue.TryDequeue(out p)) continue;
                    }
                    if (p.IsReset)
                    {
                        decoder?.Reset();
                        waitKey = true;
                        lock (_lock) _resets++;
                        continue;
                    }
                    try
                    {
                        if (waitKey && !p.Keyframe) continue;
                        waitKey = false;
                        try
                        {
                            decoder ??= _owner._codecs.CreateDecoder();
                        }
                        catch (Exception)
                        {
                            break;
                        }
                        var status = decoder.Decode(p.Span, out var picture);
                        if (status == DecodeStatus.Failed)
                        {
                            lock (_lock) _errors++;
                            decoder.Reset();
                            waitKey = true;
                            _owner._core.CameraDecoderReset(_session);
                            continue;
                        }
                        if (picture is null) continue;
                        lock (_lock) _decoded++;
                        picture.TimestampUs = p.TimestampUs;
                        if (_owner.Pace && p.PresentMonoNs != 0) WaitUntil(p.PresentMonoNs);
                        if (_stop.IsCancellationRequested || _owner._sink is not { } sink)
                        {
                            picture.Dispose();
                            continue;
                        }
                        lock (_lock) _presented++;
                        try
                        {
                            sink.CameraFrame(_session, picture);
                        }
                        catch
                        {
                            // The sink's problem; the pipe goes on.
                        }
                    }
                    finally
                    {
                        p.Return();
                    }
                }
            }
            finally
            {
                decoder?.Dispose();
                lock (_lock) DropQueued();
            }
        }

        private void WaitUntil(ulong presentNs)
        {
            var now = MonoClock.NowNs;
            if (presentNs <= now) return;
            var wait = TimeSpan.FromTicks((long)((presentNs - now) / 100));
            if (wait > MaxPresentWait) return;
            _stop.Token.WaitHandle.WaitOne(wait);
        }
    }

    private readonly record struct Packet(byte[]? Buffer, int Length, bool Keyframe, ulong PresentMonoNs, long TimestampUs)
    {
        public static readonly Packet ResetPacket = new(null, 0, false, 0, 0);

        public bool IsReset => Buffer is null;
        public ReadOnlySpan<byte> Span => Buffer.AsSpan(0, Length);

        public void Return()
        {
            if (Buffer is not null) ArrayPool<byte>.Shared.Return(Buffer);
        }
    }
}
