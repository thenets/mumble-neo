// P/Invoke bindings of libpulse (libpulse.so.0): the threaded mainloop, the
// context and its introspection, streams. Only what the backend uses. It
// works against PulseAudio itself, against PipeWire's pipewire-pulse, and in a
// Flatpak through --socket=pulseaudio.
//
// Every call that touches a context or stream is made with the mainloop's
// lock held (PulseConnection), or from a callback, which libpulse runs on the
// mainloop's thread with the lock already held. Callbacks are static
// [UnmanagedCallersOnly] methods; their userdata is a GCHandle.

using System.Runtime.InteropServices;

namespace Neo.Platform.Linux.Audio;

[StructLayout(LayoutKind.Sequential)]
internal struct PaSampleSpec
{
    public int Format;
    public uint Rate;
    public byte Channels;
}

[StructLayout(LayoutKind.Sequential)]
internal struct PaBufferAttr
{
    public uint MaxLength;
    public uint TLength;
    public uint PreBuf;
    public uint MinReq;
    public uint FragSize;
}

[StructLayout(LayoutKind.Sequential)]
internal unsafe struct PaChannelMap
{
    public byte Channels;
    public fixed int Map[32];
}

[StructLayout(LayoutKind.Sequential)]
internal unsafe struct PaCVolume
{
    public byte Channels;
    public fixed uint Values[32];
}

/// <summary>
/// The common head of pa_sink_info and pa_source_info (identical up to the
/// proplist): name, index, description, sample spec, ..., monitor index
/// (a sink's monitor source, or the sink a source monitors), flags, proplist.
/// </summary>
[StructLayout(LayoutKind.Sequential)]
internal struct PaDeviceInfoHead
{
    public nint Name;
    public uint Index;
    public nint Description;
    public PaSampleSpec SampleSpec;
    public PaChannelMap ChannelMap;
    public uint OwnerModule;
    public PaCVolume Volume;
    public int Mute;
    /// <summary>Sink: its monitor source's index. Source: the sink it monitors, or PA_INVALID_INDEX.</summary>
    public uint MonitorIndex;
    public nint MonitorName;
    public ulong Latency;
    public nint Driver;
    public int Flags;
    public nint Proplist;
}

[StructLayout(LayoutKind.Sequential)]
internal struct PaServerInfo
{
    public nint UserName;
    public nint HostName;
    public nint ServerVersion;
    public nint ServerName;
    public PaSampleSpec SampleSpec;
    public nint DefaultSinkName;
    public nint DefaultSourceName;
    public uint Cookie;
}

internal static unsafe partial class Pa
{
    private const string Lib = "libpulse.so.0";

    public const uint InvalidIndex = uint.MaxValue;

    // pa_context_state_t
    public const int ContextReady = 4, ContextFailed = 5, ContextTerminated = 6;
    // pa_stream_state_t
    public const int StreamCreating = 1, StreamReady = 2, StreamFailed = 3, StreamTerminated = 4;
    // pa_operation_state_t
    public const int OperationRunning = 0;
    // pa_context_flags_t
    public const int ContextNoAutospawn = 1;
    // pa_sample_format_t
    public const int SampleS16LE = 3, SampleFloat32LE = 5;
    // pa_stream_flags_t
    public const int StreamStartCorked = 0x0001, StreamInterpolateTiming = 0x0002, StreamAutoTimingUpdate = 0x0008,
        StreamDontMove = 0x0200, StreamAdjustLatency = 0x2000;
    // pa_seek_mode_t
    public const int SeekRelative = 0;
    // pa_subscription_mask_t / pa_subscription_event_type_t
    public const uint MaskSink = 0x0001, MaskSource = 0x0002, MaskServer = 0x0080;
    public const int FacilitySink = 0, FacilitySource = 1, FacilityServer = 7, FacilityMask = 0x0F;
    public const int EventNew = 0x00, EventChange = 0x10, EventRemove = 0x20, EventTypeMask = 0x30;

    // Threaded mainloop.
    [LibraryImport(Lib)] public static partial nint pa_threaded_mainloop_new();
    [LibraryImport(Lib)] public static partial void pa_threaded_mainloop_free(nint m);
    [LibraryImport(Lib)] public static partial int pa_threaded_mainloop_start(nint m);
    [LibraryImport(Lib)] public static partial void pa_threaded_mainloop_stop(nint m);
    [LibraryImport(Lib)] public static partial void pa_threaded_mainloop_lock(nint m);
    [LibraryImport(Lib)] public static partial void pa_threaded_mainloop_unlock(nint m);
    [LibraryImport(Lib)] public static partial void pa_threaded_mainloop_wait(nint m);
    [LibraryImport(Lib)] public static partial void pa_threaded_mainloop_signal(nint m, int waitForAccept);
    [LibraryImport(Lib)] public static partial nint pa_threaded_mainloop_get_api(nint m);
    [LibraryImport(Lib)] public static partial int pa_threaded_mainloop_in_thread(nint m);

    // Property lists.
    [LibraryImport(Lib)] public static partial nint pa_proplist_new();
    [LibraryImport(Lib)] public static partial void pa_proplist_free(nint p);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int pa_proplist_sets(nint p, string key, string value);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint pa_proplist_gets(nint p, string key);

    // Context.
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint pa_context_new_with_proplist(nint api, string name, nint proplist);
    [LibraryImport(Lib)] public static partial void pa_context_unref(nint c);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int pa_context_connect(nint c, string? server, int flags, nint spawnApi);
    [LibraryImport(Lib)] public static partial void pa_context_disconnect(nint c);
    [LibraryImport(Lib)] public static partial int pa_context_get_state(nint c);
    [LibraryImport(Lib)] public static partial int pa_context_errno(nint c);
    [LibraryImport(Lib)] public static partial nint pa_strerror(int error);
    [LibraryImport(Lib)] public static partial nint pa_get_library_version();
    [LibraryImport(Lib)] public static partial nint pa_context_get_server(nint c);
    [LibraryImport(Lib)] public static partial void pa_context_set_state_callback(nint c, delegate* unmanaged<nint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial void pa_context_set_subscribe_callback(nint c, delegate* unmanaged<nint, int, uint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial nint pa_context_subscribe(nint c, uint mask, delegate* unmanaged<nint, int, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial nint pa_context_get_server_info(nint c, delegate* unmanaged<nint, PaServerInfo*, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial nint pa_context_get_sink_info_list(nint c, delegate* unmanaged<nint, PaDeviceInfoHead*, int, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial nint pa_context_get_source_info_list(nint c, delegate* unmanaged<nint, PaDeviceInfoHead*, int, nint, void> cb, nint userdata);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint pa_context_get_sink_info_by_name(nint c, string name, delegate* unmanaged<nint, PaDeviceInfoHead*, int, nint, void> cb, nint userdata);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint pa_context_get_source_info_by_name(nint c, string name, delegate* unmanaged<nint, PaDeviceInfoHead*, int, nint, void> cb, nint userdata);

    // Operations.
    [LibraryImport(Lib)] public static partial int pa_operation_get_state(nint o);
    [LibraryImport(Lib)] public static partial void pa_operation_unref(nint o);

    // Streams.
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint pa_stream_new_with_proplist(nint c, string name, PaSampleSpec* ss, nint map, nint proplist);
    [LibraryImport(Lib)] public static partial void pa_stream_unref(nint s);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int pa_stream_connect_playback(nint s, string? dev, PaBufferAttr* attr, int flags, nint volume, nint syncStream);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int pa_stream_connect_record(nint s, string? dev, PaBufferAttr* attr, int flags);
    [LibraryImport(Lib)] public static partial int pa_stream_disconnect(nint s);
    [LibraryImport(Lib)] public static partial int pa_stream_get_state(nint s);
    [LibraryImport(Lib)] public static partial nint pa_stream_get_device_name(nint s);
    [LibraryImport(Lib)] public static partial uint pa_stream_get_device_index(nint s);
    [LibraryImport(Lib)] public static partial void pa_stream_set_moved_callback(nint s, delegate* unmanaged<nint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial PaBufferAttr* pa_stream_get_buffer_attr(nint s);
    [LibraryImport(Lib)] public static partial void pa_stream_set_state_callback(nint s, delegate* unmanaged<nint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial void pa_stream_set_write_callback(nint s, delegate* unmanaged<nint, nuint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial void pa_stream_set_read_callback(nint s, delegate* unmanaged<nint, nuint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial void pa_stream_set_underflow_callback(nint s, delegate* unmanaged<nint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial void pa_stream_set_overflow_callback(nint s, delegate* unmanaged<nint, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial int pa_stream_begin_write(nint s, void** data, nuint* nbytes);
    [LibraryImport(Lib)] public static partial int pa_stream_cancel_write(nint s);
    [LibraryImport(Lib)] public static partial int pa_stream_write(nint s, void* data, nuint nbytes, nint freeCb, long offset, int seek);
    [LibraryImport(Lib)] public static partial int pa_stream_peek(nint s, void** data, nuint* nbytes);
    [LibraryImport(Lib)] public static partial int pa_stream_drop(nint s);
    [LibraryImport(Lib)] public static partial nuint pa_stream_readable_size(nint s);
    [LibraryImport(Lib)] public static partial nint pa_stream_cork(nint s, int cork, delegate* unmanaged<nint, int, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial nint pa_stream_flush(nint s, delegate* unmanaged<nint, int, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial nint pa_stream_drain(nint s, delegate* unmanaged<nint, int, nint, void> cb, nint userdata);
    [LibraryImport(Lib)] public static partial int pa_stream_get_latency(nint s, ulong* usec, int* negative);

    public static string? Str(nint p) => p == 0 ? null : Marshal.PtrToStringUTF8(p);

    public static string Error(int code) => Str(pa_strerror(code)) ?? $"error {code}";

    /// <summary>Unref an operation nobody waits for (0 is fine).</summary>
    public static void Forget(nint op)
    {
        if (op != 0) pa_operation_unref(op);
    }

    /// <summary>Whether libpulse can be loaded at all (diagnostics, tests).</summary>
    public static bool LibraryAvailable(out string? version)
    {
        try
        {
            version = Str(pa_get_library_version());
            return true;
        }
        catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
        {
            version = null;
            return false;
        }
    }
}
