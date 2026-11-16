// One opened device pair over libpulse: a playback stream and (unless
// capture is off) a record stream on a connection of their own, so both
// streams' callbacks run on that connection's one mainloop thread, in turn.
// The Linux counterpart of Windows' WasapiDevice.
//
// Opening (the constructor: streams connected, corked):
//   - the output: the chosen sink, or the server's default (a chosen one that
//     is gone falls back to the default, with a note). A chosen sink is held
//     with DONT_MOVE; if it goes away (the stream fails, is moved anyway, or
//     the device's removal event names it: PipeWire does not always fail the
//     stream) ConfigurationChanged fires. A default one follows the default;
//   - the input likewise, from the sources;
//   - both float32 at 48 kHz (the server resamples), playback with the
//     sink's channels, capture mono; low latency: 10 ms fragments and
//     ADJUST_LATENCY (playback queues PlaybackLatencyMs, refilled every 10 ms);
//   - voice processing (echo cancellation or noise suppression on): the
//     WebRTC module (libneo_apm.so) on the capture side, fed the playback mix
//     as the far end. AudioEngineReport.Processing says "webrtc: AEC on, ..."
//     or, without the module, "unavailable: ..." (and VoiceProcessing false,
//     as Windows with no APO or DSP). Without voice processing: "raw".
//
// Real-time rules (Neo.Audio's RealTime.cs) on the mainloop thread: buffers
// are allocated here, the callbacks use pa_stream_begin_write / peek into
// the server's shared memory, run Render/Capture in blocks of at most 10 ms
// (MaxFramesPerCallback), and take no lock but the mainloop's, which libpulse
// already holds around them. Stop sets the callbacks to null under that lock
// and corks: once it returns, no callback runs.

using System.Runtime;
using System.Runtime.InteropServices;
using Neo.Audio;

namespace Neo.Platform.Linux.Audio;

internal sealed unsafe class PulseDevice : IAudioDevice
{
    public const int Rate = 48_000;
    private const int BlockFrames = Rate / 100;

    private readonly PulseConnection _conn;
    private readonly PulseOptions _options;
    private GCHandle _self;
    private nint _play, _rec;
    private readonly int _outChannels;
    private readonly WebRtcApm? _apm;
    private IAudioCallbacks? _callbacks; // read and written under the mainloop lock
    private bool _running;
    private int _closing;
    private int _lost;
    private bool _explicitOut, _explicitIn;

    // Mainloop-thread state.
    private readonly float[] _reverse = new float[BlockFrames];
    private int _reverseFill;
    private readonly float[] _near = new float[BlockFrames];
    private int _nearFill;
    private int _delayMs;

    /// <summary>Playback underflows and record overflows since the start (diagnostics, tests).</summary>
    public int Underflows;
    public int Overflows;

    public AudioEngineReport Report { get; }
    public int MaxFramesPerCallback => BlockFrames;
    public event Action? ConfigurationChanged;

    /// <summary>The echo canceller, when one runs (tests read its statistics).</summary>
    internal WebRtcApm? Apm => _apm;

    public PulseDevice(AudioEngineConfig config, PulseOptions options)
    {
        _options = options;
        _conn = PulseConnection.Connect();
        _self = GCHandle.Alloc(this);
        var notes = new List<string>();
        try
        {
            _conn.Lost += Lose;
            string outName, processing = "none";
            string? inName = null;
            bool vp = false, agc = false;
            using (_conn.Lock())
            {
                var server = _conn.Server();
                var sink = Resolve(sink: true, config.OutputId, server.Sink, notes)
                    ?? throw new AudioDeviceException("no audio output device");
                _outChannels = Math.Clamp(sink.Channels, 1, 8);
                _explicitOut = sink.Name == config.OutputId;
                _play = Connect(playback: true, sink.Name, _explicitOut, _outChannels);
                outName = Pa.Str(Pa.pa_stream_get_device_name(_play)) ?? sink.Name;

                if (config.CaptureEnabled)
                {
                    var source = Resolve(sink: false, config.InputId, server.Source, notes)
                        ?? throw new AudioDeviceException("no audio input device");
                    _explicitIn = source.Name == config.InputId;
                    _rec = Connect(playback: false, source.Name, _explicitIn, 1);
                    inName = Pa.Str(Pa.pa_stream_get_device_name(_rec)) ?? source.Name;
                }

                // A chosen device's removal, seen directly (see the top).
                if (_explicitOut || _explicitIn)
                {
                    Pa.pa_context_set_subscribe_callback(_conn.Context, &OnDeviceEvent, GCHandle.ToIntPtr(_self));
                    _conn.Wait(Pa.pa_context_subscribe(_conn.Context, Pa.MaskSink | Pa.MaskSource, PulseConnection.SignalOnSuccess, _conn.Handle));
                }
            }

            if (config.CaptureEnabled && config.VoiceProcessing)
            {
                if (!options.UseApm)
                {
                    processing = "unavailable: turned off (NEO_AUDIO_PROCESSING=off)";
                    notes.Add("no echo cancellation or noise suppression: turned off");
                }
                else if (!WebRtcApm.Available)
                {
                    processing = $"unavailable: {WebRtcApm.Why}";
                    notes.Add($"no echo cancellation or noise suppression: {WebRtcApm.Why}");
                }
                else
                {
                    try
                    {
                        _apm = new WebRtcApm(Rate, config.EchoCancellation, config.NoiseSuppression, config.Agc);
                        processing = "webrtc: " + _apm.Describe();
                        vp = true;
                        agc = config.Agc;
                    }
                    catch (InvalidOperationException e)
                    {
                        processing = $"unavailable: {e.Message}";
                        notes.Add($"no echo cancellation or noise suppression: {e.Message}");
                    }
                }
            }
            else if (config.CaptureEnabled)
            {
                processing = "raw";
            }

            Report = new AudioEngineReport
            {
                VoiceProcessing = vp,
                Agc = agc,
                InputDeviceId = inName,
                OutputDeviceId = outName,
                InputRate = _rec != 0 ? Rate : 0,
                InputChannels = _rec != 0 ? 1 : 0,
                OutputRate = Rate,
                OutputChannels = _outChannels,
                Processing = config.CaptureEnabled ? processing : null,
                Notes = notes,
            };
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    private PulseConnection.DeviceEntry? Resolve(bool sink, string? id, string? fallback, List<string> notes)
    {
        if (id is { Length: > 0 })
        {
            if (_conn.Find(sink, id) is { } d) return d;
            notes.Add($"{(sink ? "output" : "input")} {id} is not available; using the default");
        }
        if (fallback is { Length: > 0 } && _conn.Find(sink, fallback) is { } def) return def;
        // No default named (a server with no devices yet): the first one there is.
        return sink ? _conn.Sinks().FirstOrDefault() : _conn.Sources().FirstOrDefault(s => !s.IsMonitor);
    }

    /// <summary>(Lock held) Create and connect a corked stream; throws AudioDeviceException.</summary>
    private nint Connect(bool playback, string device, bool explicitDevice, int channels)
    {
        var spec = new PaSampleSpec { Format = Pa.SampleFloat32LE, Rate = Rate, Channels = (byte)channels };
        var props = Pa.pa_proplist_new();
        Pa.pa_proplist_sets(props, "media.name", playback ? "Voice" : "Microphone");
        // Not "phone": that role makes PulseAudio's module-filter-apply add its
        // own echo canceller on top of ours. Ours is a game-like voice stream.
        Pa.pa_proplist_sets(props, "media.role", "game");
        Pa.pa_proplist_sets(props, "filter.suppress", "echo-cancel");
        var s = Pa.pa_stream_new_with_proplist(_conn.Context, playback ? "Voice" : "Microphone", &spec, 0, props);
        Pa.pa_proplist_free(props);
        if (s == 0) throw new AudioDeviceException($"cannot create a stream: {_conn.LastError}");

        var ud = GCHandle.ToIntPtr(_self);
        Pa.pa_stream_set_state_callback(s, &OnStreamState, ud);
        var frameBytes = (uint)(4 * channels);
        var attr = new PaBufferAttr { MaxLength = uint.MaxValue, TLength = uint.MaxValue, PreBuf = uint.MaxValue, MinReq = uint.MaxValue, FragSize = uint.MaxValue };
        var flags = Pa.StreamStartCorked | Pa.StreamAdjustLatency | Pa.StreamInterpolateTiming | Pa.StreamAutoTimingUpdate;
        if (explicitDevice)
        {
            flags |= Pa.StreamDontMove;
            Pa.pa_stream_set_moved_callback(s, &OnMoved, ud);
        }
        int r;
        if (playback)
        {
            attr.TLength = (uint)(Rate * _options.PlaybackLatencyMs / 1000) * frameBytes;
            attr.MinReq = BlockFrames * frameBytes;
            attr.PreBuf = attr.MinReq;
            Pa.pa_stream_set_write_callback(s, &OnWrite, ud);
            Pa.pa_stream_set_underflow_callback(s, &OnUnderflow, ud);
            r = Pa.pa_stream_connect_playback(s, device, &attr, flags, 0, 0);
        }
        else
        {
            attr.FragSize = (uint)(Rate * _options.CaptureFragmentMs / 1000) * frameBytes;
            Pa.pa_stream_set_read_callback(s, &OnRead, ud);
            Pa.pa_stream_set_overflow_callback(s, &OnOverflow, ud);
            r = Pa.pa_stream_connect_record(s, device, &attr, flags);
        }
        if (r < 0 || !_conn.WaitStream(s))
        {
            var err = _conn.LastError;
            Pa.pa_stream_set_state_callback(s, null, 0);
            Pa.pa_stream_unref(s);
            throw new AudioDeviceException($"cannot open {(playback ? "output" : "input")} {device}: {err}");
        }
        return s;
    }

    public void Start(IAudioCallbacks callbacks)
    {
        if (_running) return;
        // The callbacks must not meet a blocking gen2 collection.
        GCSettings.LatencyMode = GCLatencyMode.SustainedLowLatency;
        using (_conn.Lock())
        {
            _callbacks = callbacks;
            _reverseFill = _nearFill = 0;
            // Drop the silence queued while corked: start with the mix.
            Pa.Forget(Pa.pa_stream_flush(_play, null, 0));
            Pa.Forget(Pa.pa_stream_cork(_play, 0, null, 0));
            if (_rec != 0) Pa.Forget(Pa.pa_stream_cork(_rec, 0, null, 0));
        }
        _running = true;
    }

    public void Stop()
    {
        if (!_running) return;
        using (_conn.Lock())
        {
            _callbacks = null;
            if (_rec != 0) Pa.Forget(Pa.pa_stream_cork(_rec, 1, null, 0));
            Pa.Forget(Pa.pa_stream_cork(_play, 1, null, 0));
        }
        _running = false;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _closing, 1) != 0) return;
        Stop();
        using (_conn.Lock())
        {
            foreach (var s in new[] { _rec, _play })
            {
                if (s == 0) continue;
                Pa.pa_stream_set_state_callback(s, null, 0);
                Pa.pa_stream_set_write_callback(s, null, 0);
                Pa.pa_stream_set_read_callback(s, null, 0);
                Pa.pa_stream_set_moved_callback(s, null, 0);
                Pa.pa_stream_disconnect(s);
                Pa.pa_stream_unref(s);
            }
            _rec = _play = 0;
            Pa.pa_context_set_subscribe_callback(_conn.Context, null, 0);
        }
        _conn.Dispose();
        _apm?.Dispose();
        if (_self.IsAllocated) _self.Free();
    }

    // Loss: a stream failed (its device went away, DONT_MOVE) or the server went away.

    private void Lose()
    {
        if (Volatile.Read(ref _closing) != 0 || Interlocked.Exchange(ref _lost, 1) != 0) return;
        ThreadPool.UnsafeQueueUserWorkItem(static d => d.ConfigurationChanged?.Invoke(), this, preferLocal: false);
    }

    private static PulseDevice Of(nint userdata) => (PulseDevice)GCHandle.FromIntPtr(userdata).Target!;

    [UnmanagedCallersOnly]
    private static void OnStreamState(nint s, nint userdata)
    {
        var d = Of(userdata);
        if (Pa.pa_stream_get_state(s) is Pa.StreamFailed or Pa.StreamTerminated) d.Lose();
        d._conn.Signal();
    }

    [UnmanagedCallersOnly]
    private static void OnMoved(nint s, nint userdata) => Of(userdata).Lose();

    [UnmanagedCallersOnly]
    private static void OnDeviceEvent(nint ctx, int type, uint index, nint userdata)
    {
        if ((type & Pa.EventTypeMask) != Pa.EventRemove) return;
        var d = Of(userdata);
        var facility = type & Pa.FacilityMask;
        if (facility == Pa.FacilitySink && d._explicitOut && d._play != 0 && Pa.pa_stream_get_device_index(d._play) == index) d.Lose();
        else if (facility == Pa.FacilitySource && d._explicitIn && d._rec != 0 && Pa.pa_stream_get_device_index(d._rec) == index) d.Lose();
    }

    [UnmanagedCallersOnly]
    private static void OnUnderflow(nint s, nint userdata) => Interlocked.Increment(ref Of(userdata).Underflows);

    [UnmanagedCallersOnly]
    private static void OnOverflow(nint s, nint userdata) => Interlocked.Increment(ref Of(userdata).Overflows);

    [UnmanagedCallersOnly]
    private static void OnWrite(nint s, nuint nbytes, nint userdata) => Of(userdata).Write(s, nbytes);

    [UnmanagedCallersOnly]
    private static void OnRead(nint s, nuint nbytes, nint userdata) => Of(userdata).Read(s);

    private void Write(nint s, nuint want)
    {
        var ch = _outChannels;
        var frameBytes = (nuint)(4 * ch);
        while (want >= frameBytes)
        {
            void* data;
            var n = want;
            if (Pa.pa_stream_begin_write(s, &data, &n) < 0 || data == null) return;
            var frames = (int)(n / frameBytes);
            if (frames == 0)
            {
                Pa.pa_stream_cancel_write(s);
                return;
            }
            var buf = new Span<float>(data, frames * ch);
            var cb = _callbacks;
            var done = 0;
            while (done < frames)
            {
                var f = Math.Min(frames - done, BlockFrames);
                var block = buf.Slice(done * ch, f * ch);
                if (cb is null) block.Clear();
                else
                {
                    cb.Render(block, f, ch);
                    if (_apm is not null) Reverse(block, f, ch);
                }
                done += f;
            }
            var bytes = (nuint)frames * frameBytes;
            Pa.pa_stream_write(s, data, bytes, 0, 0, Pa.SeekRelative);
            want = want > bytes ? want - bytes : 0;
        }
    }

    /// <summary>The far end: the mix just rendered, mono, to the module in 10 ms blocks.</summary>
    private void Reverse(ReadOnlySpan<float> interleaved, int frames, int ch)
    {
        var apm = _apm!;
        for (var i = 0; i < frames; i++)
        {
            float v;
            if (ch == 1) v = interleaved[i];
            else
            {
                v = 0;
                for (var c = 0; c < ch; c++) v += interleaved[i * ch + c];
                v /= ch;
            }
            _reverse[_reverseFill++] = v;
            if (_reverseFill == BlockFrames)
            {
                apm.ProcessReverse(_reverse);
                _reverseFill = 0;
            }
        }
    }

    private void Read(nint s)
    {
        while (Pa.pa_stream_readable_size(s) > 0)
        {
            void* data;
            nuint n;
            if (Pa.pa_stream_peek(s, &data, &n) < 0 || n == 0) return;
            var cb = _callbacks;
            if (data != null && cb is not null)
            {
                var samples = new ReadOnlySpan<float>(data, (int)(n / 4));
                if (_apm is null) Deliver(cb, samples);
                else Process(cb, samples);
            }
            // data == null: a hole (dropped audio); nothing to hand on.
            Pa.pa_stream_drop(s);
        }
    }

    private static void Deliver(IAudioCallbacks cb, ReadOnlySpan<float> mono)
    {
        for (var done = 0; done < mono.Length; done += BlockFrames)
        {
            var f = Math.Min(mono.Length - done, BlockFrames);
            cb.Capture(mono.Slice(done, f), f, 1);
        }
    }

    /// <summary>The near end through the module, in 10 ms blocks.</summary>
    private void Process(IAudioCallbacks cb, ReadOnlySpan<float> mono)
    {
        var apm = _apm!;
        var i = 0;
        while (i < mono.Length)
        {
            var take = Math.Min(BlockFrames - _nearFill, mono.Length - i);
            mono.Slice(i, take).CopyTo(_near.AsSpan(_nearFill));
            _nearFill += take;
            i += take;
            if (_nearFill < BlockFrames) break;
            _nearFill = 0;
            apm.ProcessCapture(_near, EchoDelayMs());
            cb.Capture(_near, BlockFrames, 1);
        }
    }

    /// <summary>The echo path's delay as the streams' latencies have it (a hint: AEC3 estimates its own).</summary>
    private int EchoDelayMs()
    {
        ulong play, rec;
        int neg;
        if (Pa.pa_stream_get_latency(_play, &play, &neg) == 0 && Pa.pa_stream_get_latency(_rec, &rec, &neg) == 0)
            _delayMs = (int)((play + rec) / 1000);
        return _delayMs;
    }
}
