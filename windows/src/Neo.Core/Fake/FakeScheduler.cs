// Timers for FakeEngine: real ones in the app, a manual clock in tests. A port
// of macos/Sources/NeoKit/Fake/FakeScheduler.swift.

namespace Neo.Core;

public interface IFakeScheduler
{
    /// <summary>Run f after ms milliseconds; returns a handle for Cancel.</summary>
    int After(double ms, Action f);

    void Cancel(int handle);

    /// <summary>Ms since the epoch.</summary>
    double Now();
}

/// <summary>
/// Real time (Swift's MainScheduler): timers from a TimeProvider, their
/// callbacks posted to the SynchronizationContext current at construction
/// (the UI thread in the app), or run on the timer thread without one.
/// </summary>
public sealed class RealScheduler : IFakeScheduler
{
    private readonly TimeProvider _time;
    private readonly SynchronizationContext? _context;
    private readonly Dictionary<int, ITimer> _timers = [];
    private readonly object _lock = new();
    private int _next;

    public RealScheduler(TimeProvider? time = null, SynchronizationContext? context = null)
    {
        _time = time ?? TimeProvider.System;
        _context = context ?? SynchronizationContext.Current;
    }

    public int After(double ms, Action f)
    {
        lock (_lock)
        {
            var id = _next++;
            var timer = _time.CreateTimer(_ => Fire(id, f), null, TimeSpan.FromMilliseconds(Math.Max(0, ms)), Timeout.InfiniteTimeSpan);
            _timers[id] = timer;
            return id;
        }
    }

    private void Fire(int id, Action f)
    {
        void Run()
        {
            lock (_lock)
            {
                if (!_timers.Remove(id, out var t)) return;
                t.Dispose();
            }
            f();
        }
        if (_context is { } c) c.Post(_ => Run(), null);
        else Run();
    }

    public void Cancel(int handle)
    {
        lock (_lock)
        {
            if (_timers.Remove(handle, out var t)) t.Dispose();
        }
    }

    public double Now() => _time.GetUtcNow().ToUnixTimeMilliseconds();
}

/// <summary>A clock that only moves when told to (tests).</summary>
public sealed class ManualScheduler(double start = 1_800_000_000_000) : IFakeScheduler
{
    private readonly record struct Timer(double Due, int Seq, Action F);

    private readonly Dictionary<int, Timer> _timers = [];
    private int _next;

    public double Time { get; private set; } = start;

    public int After(double ms, Action f)
    {
        var id = _next++;
        _timers[id] = new Timer(Time + Math.Max(0, ms), id, f);
        return id;
    }

    public void Cancel(int handle) => _timers.Remove(handle);

    public double Now() => Time;

    /// <summary>Move the clock forward, running every timer that falls due, in order.</summary>
    public void Advance(double ms)
    {
        var end = Time + ms;
        while (true)
        {
            var due = _timers.Where(t => t.Value.Due <= end)
                .OrderBy(t => t.Value.Due).ThenBy(t => t.Value.Seq).Select(t => (KeyValuePair<int, Timer>?)t)
                .FirstOrDefault();
            if (due is not { } next) break;
            _timers.Remove(next.Key);
            Time = Math.Max(Time, next.Value.Due);
            next.Value.F();
        }
        Time = end;
    }

    public int Pending => _timers.Count;
}
