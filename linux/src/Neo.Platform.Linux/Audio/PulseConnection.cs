// One connection to the sound server: a pa_threaded_mainloop (its own thread)
// and a pa_context on it, connected and READY, plus the blocking helpers the
// backend needs (wait for an operation, a stream state, the server info, the
// devices). Each user owns its own: the backend's enumeration, every
// Observe, every opened device (whose stream callbacks then have the
// mainloop thread to themselves) and the cue player.
//
// Locking: Lock() returns a scope that holds the mainloop lock; every pa_*
// call on the context or its streams happens inside one, or inside a
// callback (libpulse runs those on the mainloop thread, lock held). Never
// call Lock() from a callback, and never dispose a connection from its own
// mainloop thread.

using System.Runtime.InteropServices;
using Neo.Audio;

namespace Neo.Platform.Linux.Audio;

internal sealed unsafe class PulseConnection : IDisposable
{
    public const string AppName = "Mumble Neo";
    public const string AppId = "org.thenets.MumbleNeo";

    private GCHandle _self;
    private int _disposed;

    public nint Mainloop { get; }
    public nint Context { get; }

    /// <summary>The context failed or was terminated by the server (mainloop thread, lock held).</summary>
    public event Action? Lost;

    private PulseConnection(nint mainloop, nint context)
    {
        Mainloop = mainloop;
        Context = context;
        _self = GCHandle.Alloc(this);
    }

    public bool Ready => Pa.pa_context_get_state(Context) == Pa.ContextReady;

    /// <summary>Connect and wait until the context is ready; throws AudioDeviceException.</summary>
    public static PulseConnection Connect(string streamName = AppName)
    {
        nint ml;
        try
        {
            ml = Pa.pa_threaded_mainloop_new();
        }
        catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
        {
            throw new AudioDeviceException($"libpulse is not available: {e.Message}", e);
        }
        if (ml == 0) throw new AudioDeviceException("cannot create a PulseAudio mainloop");
        var props = Pa.pa_proplist_new();
        Pa.pa_proplist_sets(props, "application.name", AppName);
        Pa.pa_proplist_sets(props, "application.id", AppId);
        Pa.pa_proplist_sets(props, "application.icon_name", AppId);
        var ctx = Pa.pa_context_new_with_proplist(Pa.pa_threaded_mainloop_get_api(ml), streamName, props);
        Pa.pa_proplist_free(props);
        if (ctx == 0)
        {
            Pa.pa_threaded_mainloop_free(ml);
            throw new AudioDeviceException("cannot create a PulseAudio context");
        }
        var c = new PulseConnection(ml, ctx);
        Pa.pa_context_set_state_callback(ctx, &OnContextState, GCHandle.ToIntPtr(c._self));
        if (Pa.pa_context_connect(ctx, null, Pa.ContextNoAutospawn, 0) < 0)
        {
            var err = Pa.Error(Pa.pa_context_errno(ctx));
            c.Dispose();
            throw new AudioDeviceException($"cannot connect to the sound server: {err}");
        }
        if (Pa.pa_threaded_mainloop_start(ml) < 0)
        {
            c.Dispose();
            throw new AudioDeviceException("cannot start the PulseAudio mainloop");
        }
        int state;
        using (c.Lock())
        {
            while ((state = Pa.pa_context_get_state(ctx)) is not (Pa.ContextReady or Pa.ContextFailed or Pa.ContextTerminated))
                Pa.pa_threaded_mainloop_wait(ml);
        }
        if (state != Pa.ContextReady)
        {
            var err = Pa.Error(Pa.pa_context_errno(ctx));
            c.Dispose();
            throw new AudioDeviceException($"cannot connect to the sound server: {err}");
        }
        return c;
    }

    [UnmanagedCallersOnly]
    private static void OnContextState(nint ctx, nint userdata)
    {
        if (GCHandle.FromIntPtr(userdata).Target is not PulseConnection c) return;
        var st = Pa.pa_context_get_state(ctx);
        if (st is Pa.ContextFailed or Pa.ContextTerminated && Volatile.Read(ref c._disposed) == 0)
        {
            try
            {
                c.Lost?.Invoke();
            }
            catch
            {
                // A handler's failure must not unwind into libpulse.
            }
        }
        Pa.pa_threaded_mainloop_signal(c.Mainloop, 0);
    }

    public LockScope Lock()
    {
        Pa.pa_threaded_mainloop_lock(Mainloop);
        return new LockScope(Mainloop);
    }

    public readonly struct LockScope(nint mainloop) : IDisposable
    {
        public void Dispose() => Pa.pa_threaded_mainloop_unlock(mainloop);
    }

    public void Signal() => Pa.pa_threaded_mainloop_signal(Mainloop, 0);

    public string LastError => Pa.Error(Pa.pa_context_errno(Context));

    /// <summary>
    /// (Lock held) Wait until an operation is done (or the context died), then
    /// unref it. Its callback must signal the mainloop (SignalOnSuccess, or
    /// one that calls Signal), or this never wakes.
    /// </summary>
    public void Wait(nint op)
    {
        if (op == 0) throw new AudioDeviceException($"sound server request refused: {LastError}");
        while (Pa.pa_operation_get_state(op) == Pa.OperationRunning && Ready)
            Pa.pa_threaded_mainloop_wait(Mainloop);
        Pa.pa_operation_unref(op);
    }

    /// <summary>A pa_context_success_cb_t that wakes Wait: pass it with Handle as the userdata.</summary>
    public static delegate* unmanaged<nint, int, nint, void> SignalOnSuccess => &OnSuccess;

    /// <summary>This connection as callback userdata (for SignalOnSuccess).</summary>
    public nint Handle => GCHandle.ToIntPtr(_self);

    [UnmanagedCallersOnly]
    private static void OnSuccess(nint obj, int success, nint userdata)
    {
        if (GCHandle.FromIntPtr(userdata).Target is PulseConnection c) c.Signal();
    }

    /// <summary>(Lock held) Wait for a stream to leave CREATING; true when it is READY.</summary>
    public bool WaitStream(nint s)
    {
        int st;
        while ((st = Pa.pa_stream_get_state(s)) is not (Pa.StreamReady or Pa.StreamFailed or Pa.StreamTerminated) && Ready)
            Pa.pa_threaded_mainloop_wait(Mainloop);
        return st == Pa.StreamReady;
    }

    // Queries (lock held). Results come back through a GCHandle'd collector.

    public sealed record ServerDefaults(string? Sink, string? Source, string? Name, string? Version);

    public sealed record DeviceEntry(string Name, string Description, int Channels, int Rate, bool IsMonitor, bool IsBluetooth);

    private sealed class Collector(PulseConnection conn)
    {
        public readonly PulseConnection Conn = conn;
        public readonly List<DeviceEntry> Devices = [];
        public ServerDefaults? Server;
    }

    public ServerDefaults Server()
    {
        var col = new Collector(this);
        var h = GCHandle.Alloc(col);
        try
        {
            Wait(Pa.pa_context_get_server_info(Context, &OnServerInfo, GCHandle.ToIntPtr(h)));
        }
        finally
        {
            h.Free();
        }
        return col.Server ?? throw new AudioDeviceException($"no server info: {LastError}");
    }

    public List<DeviceEntry> Sinks() => List(sink: true, null);

    public List<DeviceEntry> Sources() => List(sink: false, null);

    /// <summary>The sink or source of that name, or null.</summary>
    public DeviceEntry? Find(bool sink, string name) => List(sink, name).FirstOrDefault();

    private List<DeviceEntry> List(bool sink, string? name)
    {
        var col = new Collector(this);
        var h = GCHandle.Alloc(col);
        try
        {
            var ud = GCHandle.ToIntPtr(h);
            var op = (sink, name) switch
            {
                (true, null) => Pa.pa_context_get_sink_info_list(Context, &OnDeviceInfo, ud),
                (false, null) => Pa.pa_context_get_source_info_list(Context, &OnSourceInfo, ud),
                (true, _) => Pa.pa_context_get_sink_info_by_name(Context, name, &OnDeviceInfo, ud),
                _ => Pa.pa_context_get_source_info_by_name(Context, name, &OnSourceInfo, ud),
            };
            Wait(op);
        }
        finally
        {
            h.Free();
        }
        return col.Devices;
    }

    [UnmanagedCallersOnly]
    private static void OnServerInfo(nint ctx, PaServerInfo* info, nint userdata)
    {
        var col = (Collector)GCHandle.FromIntPtr(userdata).Target!;
        if (info != null)
        {
            col.Server = new ServerDefaults(Pa.Str(info->DefaultSinkName), Pa.Str(info->DefaultSourceName),
                Pa.Str(info->ServerName), Pa.Str(info->ServerVersion));
        }
        col.Conn.Signal();
    }

    [UnmanagedCallersOnly]
    private static void OnDeviceInfo(nint ctx, PaDeviceInfoHead* info, int eol, nint userdata) => Collect(info, eol, userdata, source: false);

    [UnmanagedCallersOnly]
    private static void OnSourceInfo(nint ctx, PaDeviceInfoHead* info, int eol, nint userdata) => Collect(info, eol, userdata, source: true);

    private static void Collect(PaDeviceInfoHead* info, int eol, nint userdata, bool source)
    {
        var col = (Collector)GCHandle.FromIntPtr(userdata).Target!;
        if (eol != 0 || info == null)
        {
            col.Conn.Signal();
            return;
        }
        var name = Pa.Str(info->Name) ?? "";
        var bus = info->Proplist == 0 ? null : Pa.Str(Pa.pa_proplist_gets(info->Proplist, "device.bus"));
        col.Devices.Add(new DeviceEntry(
            name,
            Pa.Str(info->Description) ?? name,
            info->SampleSpec.Channels,
            (int)info->SampleSpec.Rate,
            IsMonitor: source && info->MonitorIndex != Pa.InvalidIndex,
            IsBluetooth: bus == "bluetooth" || name.StartsWith("bluez_", StringComparison.Ordinal)));
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        if (Pa.pa_threaded_mainloop_in_thread(Mainloop) != 0)
            throw new InvalidOperationException("a PulseAudio connection cannot be disposed from its own mainloop thread");
        using (Lock())
        {
            Pa.pa_context_set_state_callback(Context, null, 0);
            Pa.pa_context_disconnect(Context);
        }
        Pa.pa_threaded_mainloop_stop(Mainloop);
        Pa.pa_context_unref(Context);
        Pa.pa_threaded_mainloop_free(Mainloop);
        if (_self.IsAllocated) _self.Free();
    }
}
