// The platform seam of the audio engine. The Mac's AudioEngine.swift and
// Devices.swift drive AVAudioEngine and the CoreAudio HAL directly; here the
// OS part sits behind IAudioBackend / IAudioDevice, which Neo.Platform
// implements over WASAPI (and MMDevice for enumeration). Neo.Audio only
// connects a running device's two real-time callbacks to the capture sink
// and the mixer (AudioEngine.cs).
//
// The contract a device implements:
//   - Start(callbacks) begins calling, on the device's own threads:
//       callbacks.Capture(interleaved input, frames, channels)  (input rate)
//       callbacks.Render(interleaved output, frames, channels)  (output rate)
//     in fixed-size float32 blocks of at most MaxFramesPerCallback frames
//     (one device period). Both run with the RealTime.cs rules: the device
//     must not allocate or lock around them either.
//   - Stop() returns only once no callback runs any more, and none will.
//   - ConfigurationChanged fires (on any thread) when the device was lost
//     or changed format: the owner rebuilds.
// VirtualAudioDevice below is the test-mode implementation (no OS audio).

namespace Neo.Audio;

/// <summary>One endpoint, as enumeration reports it.</summary>
public sealed record AudioDeviceInfo(
    // Stable across reboots and reconnects (the WASAPI endpoint ID): what settings store.
    string Id,
    string Name,
    int InputChannels,
    int OutputChannels,
    double SampleRate,
    bool IsBluetooth = false)
{
    public bool HasInput => InputChannels > 0;
    public bool HasOutput => OutputChannels > 0;
}

/// <summary>What to open (EngineConfig on the Mac).</summary>
public sealed record AudioEngineConfig
{
    /// <summary>Device IDs; null for the system default.</summary>
    public string? InputId { get; init; }
    public string? OutputId { get; init; }
    public bool EchoCancellation { get; init; } = true;
    /// <summary>Noise suppression (the communications processing).</summary>
    public bool NoiseSuppression { get; init; } = true;
    /// <summary>The system's AGC (only with voice processing).</summary>
    public bool Agc { get; init; }
    /// <summary>False: output only, the input is never opened (no microphone).</summary>
    public bool CaptureEnabled { get; init; } = true;

    /// <summary>
    /// Whether the input runs through the system's voice processing (AEC/NS
    /// APOs on Windows, VPIO on the Mac): echo cancellation or noise
    /// suppression asks for it, and a microphone is open.
    /// </summary>
    public bool VoiceProcessing => CaptureEnabled && (EchoCancellation || NoiseSuppression);
}

/// <summary>What a start actually got, for diagnostics.</summary>
public sealed record AudioEngineReport
{
    public bool VoiceProcessing { get; init; }
    public bool Agc { get; init; }
    public string? InputDeviceId { get; init; }
    public string? OutputDeviceId { get; init; }
    public double InputRate { get; init; }
    public int InputChannels { get; init; }
    public double OutputRate { get; init; }
    public int OutputChannels { get; init; }
    /// <summary>The voice is in channel 0 of a multi-channel capture (take it, do not downmix).</summary>
    public bool CaptureFirstChannelOnly { get; init; }
    /// <summary>
    /// Which input processing runs, e.g. on Windows "apo: AEC on, NS on, ..."
    /// (the driver's communications APO), "dsp: ..." (the Voice Capture DSP),
    /// "raw", "default"; null when the device does not say.
    /// </summary>
    public string? Processing { get; init; }
    public IReadOnlyList<string> Notes { get; init; } = [];

    public override string ToString() =>
        $"vp={VoiceProcessing} agc={Agc} " + (Processing is null ? "" : $"processing=[{Processing}] ") +
        $"in={InputDeviceId ?? "-"}@{InputRate}x{InputChannels} " +
        $"out={OutputDeviceId ?? "-"}@{OutputRate}x{OutputChannels}" + (Notes.Count == 0 ? "" : " notes=" + string.Join("; ", Notes));
}

/// <summary>The two real-time callbacks a device calls (implemented by Neo.Audio's AudioEngine).</summary>
public interface IAudioCallbacks
{
    /// <summary>Captured audio: frames x channels interleaved float32 at the input rate.</summary>
    void Capture(ReadOnlySpan<float> interleaved, int frames, int channels);

    /// <summary>Fill frames x channels interleaved float32 at the output rate (every sample).</summary>
    void Render(Span<float> interleaved, int frames, int channels);
}

/// <summary>One opened capture + render stream pair (the AVAudioEngine counterpart).</summary>
public interface IAudioDevice : IDisposable
{
    /// <summary>Rates, channels and devices actually opened; valid after construction.</summary>
    AudioEngineReport Report { get; }

    /// <summary>The largest block a callback gets, in frames.</summary>
    int MaxFramesPerCallback { get; }

    /// <summary>Begin calling the callbacks on the device's threads.</summary>
    void Start(IAudioCallbacks callbacks);

    /// <summary>Stop; no callback runs once this returns.</summary>
    void Stop();

    /// <summary>The device was lost or changed format (any thread): the owner rebuilds.</summary>
    event Action? ConfigurationChanged;
}

/// <summary>Device enumeration and opening (MMDevice + WASAPI on Windows).</summary>
public interface IAudioBackend
{
    /// <summary>Every active endpoint. Needs no microphone permission (opens no stream).</summary>
    IReadOnlyList<AudioDeviceInfo> Devices();

    /// <summary>Open (not start) the device pair for a configuration; throws AudioDeviceException.</summary>
    IAudioDevice Open(AudioEngineConfig config);

    /// <summary>Call onChange (any thread) when devices come or go or a default changes; dispose to stop.</summary>
    IDisposable Observe(Action onChange);
}

public sealed class AudioDeviceException(string message, Exception? inner = null) : Exception(message, inner);

// Test mode: the clock-driven virtual device.

/// <summary>Where a virtual device's capture comes from.</summary>
public abstract class CaptureSource
{
    /// <summary>Fill the block (mono, at the device's input rate).</summary>
    public abstract void Fill(Span<float> output);

    public static CaptureSource Silence() => new SilenceSource();

    public static CaptureSource Tone(double hz, float amplitude = 0.3f, double rate = 48_000) =>
        new ToneSource(new SineSource(hz, amplitude, rate));

    /// <summary>A WAV file (float32 or 16-bit PCM, channels averaged), looped or then silence.</summary>
    public static CaptureSource Wav(string path, bool loop = false) => new SamplesSource(WavWriter.Read(path).Samples, loop);

    public static CaptureSource Samples(float[] samples, bool loop = false) => new SamplesSource(samples, loop);

    private sealed class SilenceSource : CaptureSource
    {
        public override void Fill(Span<float> output) => output.Clear();
    }

    private sealed class ToneSource(SineSource sine) : CaptureSource
    {
        private SineSource _sine = sine;

        public override void Fill(Span<float> output) => _sine.Fill(output);
    }

    private sealed class SamplesSource(float[] samples, bool loop) : CaptureSource
    {
        private int _pos;

        public override void Fill(Span<float> output)
        {
            var i = 0;
            while (i < output.Length)
            {
                if (_pos >= samples.Length)
                {
                    if (!loop || samples.Length == 0)
                    {
                        output[i..].Clear();
                        return;
                    }
                    _pos = 0;
                }
                var n = Math.Min(output.Length - i, samples.Length - _pos);
                samples.AsSpan(_pos, n).CopyTo(output[i..]);
                _pos += n;
                i += n;
            }
        }
    }
}

public enum VirtualClock
{
    /// <summary>Nothing moves until the owner calls Capture/Render/Advance (the Mac's offline manual rendering).</summary>
    Manual,
    /// <summary>A thread advances one block per block period of real time.</summary>
    RealTime,
}

public sealed record VirtualDeviceOptions
{
    public double Rate { get; init; } = 48_000;
    /// <summary>Frames per block (10 ms at 48 kHz by default).</summary>
    public int BlockFrames { get; init; } = 480;
    public int InputChannels { get; init; } = 1;
    public int OutputChannels { get; init; } = 1;
    /// <summary>Null: no capture side (the input is not opened).</summary>
    public CaptureSource? Capture { get; init; } = CaptureSource.Silence();
    /// <summary>Write everything rendered to this mono float32 WAV file.</summary>
    public string? RecordPath { get; init; }
    public VirtualClock Clock { get; init; } = VirtualClock.Manual;
}

/// <summary>
/// A device with no OS audio at all, for test mode and host tests: capture
/// comes from a CaptureSource (silence, a tone, a WAV file), render output
/// goes to the caller and optionally a WAV file, and time is either advanced
/// by the caller (Manual) or by a thread on the real clock (RealTime).
/// </summary>
public sealed class VirtualAudioDevice : IAudioDevice
{
    private readonly VirtualDeviceOptions _options;
    private readonly float[] _mono;
    private readonly float[] _interleaved;
    private readonly WavWriter? _recorder;
    private volatile IAudioCallbacks? _callbacks;
    private Thread? _thread;
    private volatile bool _stop;
    private long _framesRendered;

    public VirtualAudioDevice(VirtualDeviceOptions? options = null, string id = "virtual")
    {
        _options = options ?? new VirtualDeviceOptions();
        var block = _options.BlockFrames;
        var ch = Math.Max(_options.InputChannels, _options.OutputChannels);
        _mono = new float[block];
        _interleaved = new float[block * Math.Max(1, ch)];
        Report = new AudioEngineReport
        {
            InputDeviceId = _options.Capture is null ? null : id,
            OutputDeviceId = id,
            InputRate = _options.Capture is null ? 0 : _options.Rate,
            InputChannels = _options.Capture is null ? 0 : _options.InputChannels,
            OutputRate = _options.Rate,
            OutputChannels = _options.OutputChannels,
        };
        if (_options.RecordPath is { } path) _recorder = new WavWriter(path, (int)_options.Rate);
    }

    public AudioEngineReport Report { get; }

    public int MaxFramesPerCallback => _options.BlockFrames;

    /// <summary>Frames rendered since the start.</summary>
    public long FramesRendered => Interlocked.Read(ref _framesRendered);

    public event Action? ConfigurationChanged;

    /// <summary>Tell the owner the "device" changed (tests of the rebuild path).</summary>
    public void SimulateConfigurationChange() => ConfigurationChanged?.Invoke();

    public void Start(IAudioCallbacks callbacks)
    {
        _callbacks = callbacks;
        if (_options.Clock != VirtualClock.RealTime || _thread is not null) return;
        _stop = false;
        _thread = new Thread(RunClock) { Name = "neo.audio.virtual", IsBackground = true, Priority = ThreadPriority.Highest };
        _thread.Start();
    }

    public void Stop()
    {
        _stop = true;
        _thread?.Join();
        _thread = null;
        _callbacks = null;
    }

    public void Dispose()
    {
        Stop();
        _recorder?.Close();
    }

    /// <summary>Manual clock: one capture block of n frames (at most a block) into the callbacks.</summary>
    public void Capture(int frames)
    {
        var cb = _callbacks;
        if (cb is null || _options.Capture is null) return;
        var done = 0;
        while (done < frames)
        {
            var n = Math.Min(frames - done, _options.BlockFrames);
            var mono = _mono.AsSpan(0, n);
            _options.Capture.Fill(mono);
            var ch = Math.Max(1, _options.InputChannels);
            if (ch == 1)
            {
                cb.Capture(mono, n, 1);
            }
            else
            {
                var il = _interleaved.AsSpan(0, n * ch);
                for (var i = 0; i < n; i++)
                {
                    for (var c = 0; c < ch; c++) il[i * ch + c] = mono[i];
                }
                cb.Capture(il, n, ch);
            }
            done += n;
        }
    }

    /// <summary>Manual clock: pull output.Length mono frames of render output (the first channel).</summary>
    public void Render(Span<float> output)
    {
        var cb = _callbacks;
        if (cb is null)
        {
            output.Clear();
            return;
        }
        var done = 0;
        var ch = Math.Max(1, _options.OutputChannels);
        while (done < output.Length)
        {
            var n = Math.Min(output.Length - done, _options.BlockFrames);
            var il = _interleaved.AsSpan(0, n * ch);
            cb.Render(il, n, ch);
            var dst = output.Slice(done, n);
            if (ch == 1) il.CopyTo(dst);
            else for (var i = 0; i < n; i++) dst[i] = il[i * ch];
            _recorder?.Write(dst);
            done += n;
        }
        Interlocked.Add(ref _framesRendered, output.Length);
    }

    /// <summary>Manual clock convenience: pull n frames into a new array.</summary>
    public float[] Render(int frames)
    {
        var o = new float[frames];
        Render(o);
        return o;
    }

    /// <summary>One block of both sides: capture, then render (what the RealTime clock does per tick).</summary>
    public void Advance(Span<float> output)
    {
        Capture(output.Length);
        Render(output);
    }

    private void RunClock()
    {
        var block = _options.BlockFrames;
        var buf = new float[block];
        var periodTicks = (long)(block / _options.Rate * System.Diagnostics.Stopwatch.Frequency);
        var next = System.Diagnostics.Stopwatch.GetTimestamp();
        while (!_stop)
        {
            Advance(buf);
            next += periodTicks;
            var wait = next - System.Diagnostics.Stopwatch.GetTimestamp();
            if (wait > 0)
            {
                Thread.Sleep(TimeSpan.FromTicks(wait * TimeSpan.TicksPerSecond / System.Diagnostics.Stopwatch.Frequency));
            }
            else if (-wait > 10 * periodTicks)
            {
                // Far behind (a stalled machine): do not try to catch up in a burst.
                next = System.Diagnostics.Stopwatch.GetTimestamp();
            }
        }
    }
}

/// <summary>A backend with one virtual device (test mode; listing without any OS audio).</summary>
public sealed class VirtualAudioBackend(VirtualDeviceOptions? options = null) : IAudioBackend
{
    public const string DeviceId = "virtual";

    private readonly VirtualDeviceOptions _options = options ?? new VirtualDeviceOptions();

    /// <summary>The device the last Open returned (tests drive its manual clock).</summary>
    public VirtualAudioDevice? Last { get; private set; }

    public IReadOnlyList<AudioDeviceInfo> Devices() =>
        [new AudioDeviceInfo(DeviceId, "Virtual audio device", _options.InputChannels, _options.OutputChannels, _options.Rate)];

    public IAudioDevice Open(AudioEngineConfig config)
    {
        var o = config.CaptureEnabled ? _options : _options with { Capture = null };
        Last = new VirtualAudioDevice(o, DeviceId);
        return Last;
    }

    public IDisposable Observe(Action onChange) => new Nothing();

    private sealed class Nothing : IDisposable
    {
        public void Dispose() { }
    }
}
