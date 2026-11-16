// The output mixer (render thread) and the capture sink (input thread): the
// only code that runs on the device's real-time threads. See RealTime.cs for
// the rules. Port of macos/Sources/NeoAudio/Mixer.swift.
//
// Mixer: one slot per remote speaker (assigned by the decode thread), each an
// SPSC ring the decode thread fills with playout output at the output rate.
// Per slot an atomic target gain (local volume, local mute, priority duck,
// computed off the real-time thread as in web/src/audio/graph.ts) that the
// render thread glides toward with a 15 ms time constant (no zipper noise).
// Then output volume and the soft limiter (the same knee as AutoLevel's).
// Deafen gives silence (the slots are still drained).

namespace Neo.Audio;

public static class MixerTuning
{
    /// <summary>Speaker slots (a 64-bit talking bitmap covers them).</summary>
    public const int Slots = 64;
    /// <summary>Samples per slot ring (~170 ms at 48 kHz).</summary>
    public const int SlotCapacity = 8192;
    /// <summary>Largest render quantum handled in one pass; bigger ones are split.</summary>
    public const int MaxFrames = 4096;
    /// <summary>Gain changes glide with this time constant, s (graph.ts GLIDE_S).</summary>
    public const double GlideS = 0.015;
    /// <summary>Gain applied to everyone else while a priority speaker talks (~ -10 dB, graph.ts DUCK_GAIN).</summary>
    public const float DuckGain = 0.3f;

    /// <summary>
    /// The per-slot gain the web's AudioGraph.gainOf computes: muted gives 0,
    /// else the local volume, ducked while a priority speaker other than this
    /// one talks.
    /// </summary>
    public static float SpeakerGain(float volume, bool muted, bool priorityTalking, bool isPriority)
    {
        if (muted) return 0;
        var ducked = priorityTalking && !isPriority;
        return Math.Max(0, volume) * (ducked ? DuckGain : 1);
    }
}

/// <summary>What the render thread runs: preallocated arrays only.</summary>
public sealed class MixerCore
{
    private readonly SpscRing[] _rings;
    /// <summary>1 while the decode thread has a speaker in the slot.</summary>
    private readonly int[] _active;
    /// <summary>1: jump to the target gain instead of gliding (a new speaker in the slot).</summary>
    private readonly int[] _snap;
    /// <summary>Target gains (atomic float bits).</summary>
    private readonly int[] _target;
    /// <summary>Render-thread-only.</summary>
    private readonly float[] _current;
    private readonly float[] _scratch = new float[2 * MixerTuning.MaxFrames];
    // Control cells (atomic).
    private int _outputVolume;
    private int _deafened;
    private int _glideAlpha;
    private int _lastFrames;
    private int _renders;
    /// <summary>Optional tap of the mixed output (NEO_TEST_RECORD); null = none.</summary>
    private volatile SpscRing? _record;

    internal MixerCore(int slots, int slotCapacity)
    {
        SlotCount = slots;
        _rings = new SpscRing[slots];
        for (var i = 0; i < slots; i++) _rings[i] = new SpscRing(slotCapacity);
        _active = new int[slots];
        _snap = new int[slots];
        Array.Fill(_snap, 1);
        _target = new int[slots];
        Array.Fill(_target, BitConverter.SingleToInt32Bits(1f));
        _current = new float[slots];
        Array.Fill(_current, 1f);
    }

    public int SlotCount { get; }

    public SpscRing Ring(int slot) => _rings[slot];

    /// <summary>Render mono samples into output. Real-time safe.</summary>
    public void Render(Span<float> output)
    {
        var done = 0;
        while (done < output.Length)
        {
            var m = Math.Min(output.Length - done, MixerTuning.MaxFrames);
            RenderChunk(output.Slice(done, m));
            done += m;
        }
        Volatile.Write(ref _lastFrames, output.Length);
        Interlocked.Increment(ref _renders);
    }

    private void RenderChunk(Span<float> output)
    {
        var n = output.Length;
        output.Clear();
        var deaf = Volatile.Read(ref _deafened) != 0;
        var alpha = BitConverter.Int32BitsToSingle(Volatile.Read(ref _glideAlpha));
        var scratch = _scratch.AsSpan(0, n);
        for (var s = 0; s < SlotCount; s++)
        {
            if (Volatile.Read(ref _active[s]) == 0) continue;
            var got = _rings[s].Read(scratch);
            if (deaf || got == 0) continue;
            var t = AtomicFloats.Load(_target, s);
            var g = _current[s];
            if (Interlocked.Exchange(ref _snap[s], 0) != 0) g = t;
            for (var i = 0; i < got; i++)
            {
                g += (t - g) * alpha;
                output[i] += scratch[i] * g;
            }
            _current[s] = g;
        }
        if (deaf)
        {
            output.Clear();
        }
        else
        {
            var vol = BitConverter.Int32BitsToSingle(Volatile.Read(ref _outputVolume));
            for (var i = 0; i < n; i++) output[i] = SoftClip.Limit(output[i] * vol);
        }
        _record?.Write(output);
    }

    /// <summary>
    /// Render frames into an interleaved buffer of the given channel count:
    /// the mono mix goes to every channel. Real-time safe.
    /// </summary>
    public void RenderInterleaved(Span<float> output, int frames, int channels)
    {
        if (channels <= 1)
        {
            Render(output[..frames]);
            return;
        }
        var done = 0;
        while (done < frames)
        {
            var m = Math.Min(frames - done, MixerTuning.MaxFrames);
            // Mix into the second half of the scratch, then spread.
            var tmp = _scratch.AsSpan(MixerTuning.MaxFrames, m);
            Render(tmp);
            for (var i = 0; i < m; i++)
            {
                var v = tmp[i];
                var o = (done + i) * channels;
                for (var c = 0; c < channels; c++) output[o + c] = v;
            }
            done += m;
        }
    }

    // Control side (MixerStorage).
    internal void SetOutputVolume(float v) => Volatile.Write(ref _outputVolume, BitConverter.SingleToInt32Bits(Math.Max(0, v)));
    internal void SetDeafened(bool on) => Volatile.Write(ref _deafened, on ? 1 : 0);
    internal bool Deafened => Volatile.Read(ref _deafened) != 0;
    internal void SetGlideAlpha(float a) => Volatile.Write(ref _glideAlpha, BitConverter.SingleToInt32Bits(a));
    internal int LastFrames => Volatile.Read(ref _lastFrames);
    internal int Renders => Volatile.Read(ref _renders);
    internal void SetRecord(SpscRing? r) => _record = r;

    internal void Activate(int slot, float gain)
    {
        AtomicFloats.Store(_target, slot, gain);
        Volatile.Write(ref _snap[slot], 1);
        Volatile.Write(ref _active[slot], 1);
    }

    internal void Deactivate(int slot) => Volatile.Write(ref _active[slot], 0);
    internal void SetGain(int slot, float g) => AtomicFloats.Store(_target, slot, g);
    internal float Gain(int slot) => AtomicFloats.Load(_target, slot);
}

/// <summary>
/// Owns the mixer and is the non-real-time side's handle on it: the decode
/// thread assigns slots and sets gains; the controller sets output volume and
/// deafen.
/// </summary>
public sealed class MixerStorage
{
    public MixerStorage(int slots = MixerTuning.Slots, int slotCapacity = MixerTuning.SlotCapacity)
    {
        Core = new MixerCore(slots, slotCapacity);
        SetOutputVolume(1);
        SetOutputRate(48_000);
    }

    public MixerCore Core { get; }

    public int SlotCount => Core.SlotCount;

    // Controller side.
    public void SetOutputVolume(float v) => Core.SetOutputVolume(v);

    public void SetDeafened(bool on) => Core.SetDeafened(on);

    public bool Deafened => Core.Deafened;

    /// <summary>The rate the render thread runs at (sets the glide coefficient).</summary>
    public void SetOutputRate(double rate) => Core.SetGlideAlpha((float)(1 - Math.Exp(-1 / (MixerTuning.GlideS * rate))));

    /// <summary>Frames in the last render call (the decode thread fills rings to a multiple of it).</summary>
    public int LastRenderFrames => Core.LastFrames;

    public int RenderCount => Core.Renders;

    /// <summary>Tap the mixed output into a ring (call while no device runs).</summary>
    public SpscRing EnableRecording(int capacity)
    {
        var r = new SpscRing(capacity);
        Core.SetRecord(r);
        return r;
    }

    // Decode-thread side.
    public void Activate(int slot, float gain) => Core.Activate(slot, gain);

    public void Deactivate(int slot) => Core.Deactivate(slot);

    public void SetGain(int slot, float g) => Core.SetGain(slot, g);

    public float Gain(int slot) => Core.Gain(slot);
}

/// <summary>
/// The input side's real-time half: downmix whatever the capture device
/// delivers to mono and push it into the capture ring for the TX thread.
/// </summary>
public sealed class CaptureSink
{
    private long _overruns;

    internal CaptureSink(SpscRing ring) => Ring = ring;

    public SpscRing Ring { get; }

    /// <summary>Samples dropped because the TX thread fell behind.</summary>
    public long Overruns => Interlocked.Read(ref _overruns);

    /// <summary>
    /// Interleaved samples, frames x channels. firstChannelOnly takes channel
    /// 0 instead of the mean of all channels (voice processing puts the
    /// processed voice there).
    /// </summary>
    public void WriteInterleaved(ReadOnlySpan<float> samples, int frames, int channels, bool firstChannelOnly = false)
    {
        var ch = Math.Max(1, channels);
        int written;
        if (ch == 1)
        {
            written = Ring.Write(samples[..frames]);
        }
        else
        {
            var m = Ring.BeginWrite(frames);
            if (firstChannelOnly)
            {
                for (var i = 0; i < m; i++) Ring.Put(i, samples[i * ch]);
            }
            else
            {
                var inv = 1f / ch;
                for (var i = 0; i < m; i++)
                {
                    var s = 0f;
                    for (var c = 0; c < ch; c++) s += samples[i * ch + c];
                    Ring.Put(i, s * inv);
                }
            }
            Ring.Commit(m);
            written = m;
        }
        if (written < frames) Interlocked.Add(ref _overruns, frames - written);
    }

    /// <summary>
    /// Planar (non-interleaved) samples: channel c's frames at
    /// samples[c * frames ..]. Downmixed to the mean, or channel 0 only.
    /// </summary>
    public void WritePlanar(ReadOnlySpan<float> samples, int frames, int channels, bool firstChannelOnly = false)
    {
        var ch = Math.Max(1, channels);
        int written;
        if (ch == 1 || firstChannelOnly)
        {
            written = Ring.Write(samples[..frames]);
        }
        else
        {
            var m = Ring.BeginWrite(frames);
            var inv = 1f / ch;
            for (var i = 0; i < m; i++)
            {
                var s = 0f;
                for (var c = 0; c < ch; c++) s += samples[c * frames + i];
                Ring.Put(i, s * inv);
            }
            Ring.Commit(m);
            written = m;
        }
        if (written < frames) Interlocked.Add(ref _overruns, frames - written);
    }
}

/// <summary>Owns the capture ring and its sink.</summary>
public sealed class CaptureStorage(int capacity = 1 << 15)
{
    public CaptureSink Sink { get; } = new(new SpscRing(capacity));

    public SpscRing Ring => Sink.Ring;

    public long Overruns => Sink.Overruns;
}
