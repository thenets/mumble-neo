// IAudioBackend.Observe over libpulse: a connection of its own subscribed to
// sink, source and server events. What counts as a change:
//   - a sink or source that appears or goes away (a monitor too: harmless);
//   - the default sink or source changing (on a server event, or a sink or
//     source change, the server info is compared with the last one; other
//     changes are ignored);
//   - the connection failing (the sound server restarted or went away), and
//     again when a reconnect (every two seconds) succeeds.
// Volume and port changes of a device are not changes. Bursts (a USB headset
// brings a sink, a source and a monitor at once) are coalesced: onChange runs
// once, 150 ms after the last event, on a thread-pool thread.

using System.Runtime.InteropServices;
using Neo.Audio;

namespace Neo.Platform.Linux.Audio;

internal sealed unsafe class PulseObservation : IDisposable
{
    private const int CoalesceMs = 150;
    private const int ReconnectMs = 2000;

    private readonly Action _onChange;
    private readonly Timer _debounce;
    private readonly Timer _reconnect;
    private readonly object _gate = new();
    private GCHandle _self;
    private PulseConnection? _conn;
    private string? _defaultSink, _defaultSource;
    private int _disposed;

    public PulseObservation(Action onChange)
    {
        _onChange = onChange;
        _self = GCHandle.Alloc(this);
        _debounce = new Timer(_ => Fire());
        _reconnect = new Timer(_ => TryConnect());
        if (!TryConnect()) throw new AudioDeviceException("cannot watch audio devices: the sound server does not answer");
    }

    private bool TryConnect()
    {
        lock (_gate)
        {
            if (Volatile.Read(ref _disposed) != 0) return false;
            if (_conn is not null) return true;
            var reconnected = _defaultSink is not null || _defaultSource is not null;
            PulseConnection? c = null;
            try
            {
                c = PulseConnection.Connect();
                Subscribe(c);
            }
            catch (AudioDeviceException)
            {
                c?.Dispose();
                _reconnect.Change(ReconnectMs, Timeout.Infinite);
                return false;
            }
            _conn = c;
            if (reconnected) Schedule();
            return true;
        }
    }

    private void Subscribe(PulseConnection c)
    {
        using (c.Lock())
        {
            var s = c.Server();
            _defaultSink = s.Sink;
            _defaultSource = s.Source;
            Pa.pa_context_set_subscribe_callback(c.Context, &OnEvent, GCHandle.ToIntPtr(_self));
            c.Wait(Pa.pa_context_subscribe(c.Context, Pa.MaskSink | Pa.MaskSource | Pa.MaskServer, PulseConnection.SignalOnSuccess, c.Handle));
            c.Lost += OnLost;
        }
    }

    /// <summary>(Mainloop thread) The connection died: report it, and reconnect from the thread pool.</summary>
    private void OnLost()
    {
        Schedule();
        ThreadPool.UnsafeQueueUserWorkItem(static o =>
        {
            var self = (PulseObservation)o!;
            lock (self._gate)
            {
                // Disposed under the lock, so Dispose below never frees the
                // handle while a dead connection could still call back.
                self._conn?.Dispose();
                self._conn = null;
            }
            if (Volatile.Read(ref self._disposed) == 0) self._reconnect.Change(ReconnectMs, Timeout.Infinite);
        }, this);
    }

    [UnmanagedCallersOnly]
    private static void OnEvent(nint ctx, int type, uint index, nint userdata)
    {
        if (GCHandle.FromIntPtr(userdata).Target is not PulseObservation o) return;
        var facility = type & Pa.FacilityMask;
        var kind = type & Pa.EventTypeMask;
        if (facility is Pa.FacilitySink or Pa.FacilitySource && kind is Pa.EventNew or Pa.EventRemove)
        {
            o.Schedule();
        }
        else if (facility is Pa.FacilityServer or Pa.FacilitySink or Pa.FacilitySource)
        {
            // Did a default change? PulseAudio says so with a server event,
            // pipewire-pulse (also) with a change of the sink or source: ask,
            // and compare in the answer.
            Pa.Forget(Pa.pa_context_get_server_info(ctx, &OnServerInfo, userdata));
        }
    }

    [UnmanagedCallersOnly]
    private static void OnServerInfo(nint ctx, PaServerInfo* info, nint userdata)
    {
        if (info == null || GCHandle.FromIntPtr(userdata).Target is not PulseObservation o) return;
        var sink = Pa.Str(info->DefaultSinkName);
        var source = Pa.Str(info->DefaultSourceName);
        if (sink == o._defaultSink && source == o._defaultSource) return;
        o._defaultSink = sink;
        o._defaultSource = source;
        o.Schedule();
    }

    private void Schedule()
    {
        if (Volatile.Read(ref _disposed) == 0) _debounce.Change(CoalesceMs, Timeout.Infinite);
    }

    private void Fire()
    {
        if (Volatile.Read(ref _disposed) != 0) return;
        try
        {
            _onChange();
        }
        catch (Exception e)
        {
            Neo.Shell.Log.Error("audio device change", e);
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _debounce.Dispose();
        _reconnect.Dispose();
        lock (_gate)
        {
            _conn?.Dispose();
            _conn = null;
        }
        if (_self.IsAllocated) _self.Free();
    }
}
