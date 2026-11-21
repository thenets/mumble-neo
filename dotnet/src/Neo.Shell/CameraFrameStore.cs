// The engine's camera sink as the shells use it: the newest picture of each
// camera (older ones are dropped as soon as a newer one arrives, so a busy
// UI thread never piles frames up), an event to schedule a redraw, and
// per-camera counters (test mode's "camera frames", diagnostics). AppServices
// sets it as the engine's sink; a tile takes its newest frame when it draws.

using System.Collections.Concurrent;
using Neo.Core;

namespace Neo.Shell;

/// <summary>What arrived for one camera; Luma is the newest picture's mean luma, sampled (0 black ... 255 white).</summary>
public readonly record struct CameraFrameCounters(long Frames, int Width, int Height, bool Mirrored, int Luma = 0);

public sealed class CameraFrameStore : ICameraFrameSink, IDisposable
{
    private readonly Dictionary<uint, VideoFrame> _latest = [];
    private readonly Lock _lock = new();
    private readonly ConcurrentDictionary<uint, CameraFrameCounters> _counters = new();

    /// <summary>A new picture of session (on a worker thread): post a redraw to the UI thread.</summary>
    public event Action<uint>? Updated;

    /// <summary>No more pictures of session (on any thread): clear its tile.</summary>
    public event Action<uint>? Ended;

    public void CameraFrame(uint session, VideoFrame frame)
    {
        var luma = SampledLuma(frame);
        _counters.AddOrUpdate(session, _ => new CameraFrameCounters(1, frame.Width, frame.Height, frame.Mirrored, luma),
            (_, c) => new CameraFrameCounters(c.Frames + 1, frame.Width, frame.Height, frame.Mirrored, luma));
        VideoFrame? old;
        lock (_lock)
        {
            old = _latest.GetValueOrDefault(session);
            _latest[session] = frame;
        }
        if (old is not null && !ReferenceEquals(old, frame)) old.Dispose();
        Updated?.Invoke(session);
    }

    /// <summary>The mean of every 8th luma sample of every 8th row: cheap enough per frame.</summary>
    public static int SampledLuma(VideoFrame f)
    {
        long sum = 0, n = 0;
        var y = f.Y;
        for (var r = 0; r < f.Height; r += 8)
        {
            var row = y.Slice(r * f.StrideY, f.Width);
            for (var c = 0; c < row.Length; c += 8)
            {
                sum += row[c];
                n++;
            }
        }
        return n == 0 ? 0 : (int)(sum / n);
    }

    public void CameraEnded(uint session)
    {
        VideoFrame? f;
        lock (_lock)
        {
            _latest.Remove(session, out f);
        }
        f?.Dispose();
        Ended?.Invoke(session);
    }

    /// <summary>The newest picture of session, now owned by the caller (null: none new since the last take).</summary>
    public VideoFrame? Take(uint session)
    {
        lock (_lock)
        {
            return _latest.Remove(session, out var f) ? f : null;
        }
    }

    public CameraFrameCounters Counters(uint session) => _counters.GetValueOrDefault(session);

    /// <summary>Every camera that ever had a picture, with its counters.</summary>
    public IReadOnlyDictionary<uint, CameraFrameCounters> AllCounters => new Dictionary<uint, CameraFrameCounters>(_counters);

    public void Dispose()
    {
        List<VideoFrame> all;
        lock (_lock)
        {
            all = [.. _latest.Values];
            _latest.Clear();
        }
        foreach (var f in all) f.Dispose();
    }
}
