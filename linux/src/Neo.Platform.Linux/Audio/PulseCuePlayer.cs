// The chat cues (message, join, leave) on Linux: Neo.Core's ChatSounds
// synthesised once each, played on the default sink in a short playback
// stream of their own (media.role "event"), never through the voice engine,
// so they are neither sent nor recorded. Windows' ChatSoundPlayer
// (PlaySound) counterpart.
//
// A cue still playing is cut off when the next one starts, as PlaySound's
// SND_ASYNC and the Mac's stop-then-play do. The connection is made on the
// first cue and again after it fails; Play returns false when the sound
// server refuses (none running, say).

using System.Runtime.InteropServices;
using Neo.Audio;
using Neo.Core;
using Neo.Shell;

namespace Neo.Platform.Linux.Audio;

public sealed unsafe class PulseCuePlayer : ICuePlayer, IDisposable
{
    public const int Rate = 44_100;

    private readonly object _gate = new();
    private readonly Dictionary<ChatSound, float[]> _samples = [];
    private PulseConnection? _conn;
    private nint _current;
    private GCHandle _self;
    private bool _disposed;

    public PulseCuePlayer()
    {
        _self = GCHandle.Alloc(this);
    }

    /// <summary>The cues finished playing (drained) since construction (tests).</summary>
    public int Completed;

    public bool Play(ChatSound sound)
    {
        float[] samples;
        lock (_gate)
        {
            if (_disposed) return false;
            if (!_samples.TryGetValue(sound, out samples!))
            {
                samples = ChatSounds.Samples(sound, Rate);
                _samples[sound] = samples;
            }
        }
        try
        {
            lock (_gate)
            {
                if (_conn is { Ready: false })
                {
                    _conn.Dispose();
                    _conn = null;
                    _current = 0;
                }
                _conn ??= PulseConnection.Connect();
                using (_conn.Lock()) return Start(_conn, sound, samples);
            }
        }
        catch (AudioDeviceException e)
        {
            Log.Error("chat sound", e);
            return false;
        }
    }

    /// <summary>(Lock held) Cut the cue playing, start this one: write it all, then drain and let go.</summary>
    private bool Start(PulseConnection c, ChatSound sound, float[] samples)
    {
        StopCurrent();
        var spec = new PaSampleSpec { Format = Pa.SampleFloat32LE, Rate = Rate, Channels = 1 };
        var props = Pa.pa_proplist_new();
        Pa.pa_proplist_sets(props, "media.role", "event");
        Pa.pa_proplist_sets(props, "media.name", sound switch
        {
            ChatSound.Message => "Chat message",
            ChatSound.Join => "User joined",
            _ => "User left",
        });
        var s = Pa.pa_stream_new_with_proplist(c.Context, "Chat sound", &spec, 0, props);
        Pa.pa_proplist_free(props);
        if (s == 0) return false;
        Pa.pa_stream_set_state_callback(s, &OnState, GCHandle.ToIntPtr(_self));
        if (Pa.pa_stream_connect_playback(s, null, null, 0, 0, 0) < 0 || !c.WaitStream(s))
        {
            Pa.pa_stream_set_state_callback(s, null, 0);
            Pa.pa_stream_unref(s);
            return false;
        }
        fixed (float* p = samples)
        {
            // libpulse copies the data (no free callback).
            if (Pa.pa_stream_write(s, p, (nuint)(samples.Length * 4), 0, 0, Pa.SeekRelative) < 0)
            {
                Pa.pa_stream_set_state_callback(s, null, 0);
                Pa.pa_stream_disconnect(s);
                Pa.pa_stream_unref(s);
                return false;
            }
        }
        _current = s;
        Pa.Forget(Pa.pa_stream_drain(s, &OnDrained, GCHandle.ToIntPtr(_self)));
        return true;
    }

    /// <summary>(Lock held, or the mainloop thread) Disconnect the cue stream, if any.</summary>
    private void StopCurrent()
    {
        var s = _current;
        if (s == 0) return;
        _current = 0;
        Pa.pa_stream_set_state_callback(s, null, 0);
        Pa.pa_stream_disconnect(s);
        Pa.pa_stream_unref(s);
    }

    [UnmanagedCallersOnly]
    private static void OnState(nint s, nint userdata)
    {
        if (GCHandle.FromIntPtr(userdata).Target is PulseCuePlayer p) p._conn?.Signal();
    }

    [UnmanagedCallersOnly]
    private static void OnDrained(nint s, int success, nint userdata)
    {
        // A cut-off cue's drain comes back unsuccessful, for a stream that is no longer current.
        if (GCHandle.FromIntPtr(userdata).Target is not PulseCuePlayer p || s != p._current) return;
        if (success != 0) Interlocked.Increment(ref p.Completed);
        p.StopCurrent();
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            if (_conn is not null)
            {
                using (_conn.Lock()) StopCurrent();
                _conn.Dispose();
                _conn = null;
            }
        }
        if (_self.IsAllocated) _self.Free();
    }
}
