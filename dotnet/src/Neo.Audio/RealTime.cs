// Real-time primitives: what the device threads (the WASAPI capture and
// render callbacks, or the virtual device's clock) are allowed to touch.
// Port of macos/Sources/NeoAudio/RealTime.swift.
//
// THE RULES (audit everything reachable from CaptureSink.Write* and
// MixerCore.Render* against them):
//   - no allocation: only preallocated arrays, spans and stackalloc; no
//     LINQ, no closures, no boxing, no string formatting;
//   - no locks, no Monitor, no logging, no calls into libneo or opus;
//   - only Volatile / Interlocked operations (wait-free) and plain memory
//     owned by exactly one thread.
// The storage behind these types is created on the main/worker side and
// outlives every device that uses it: the device stops before it is dropped.

using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace Neo.Audio;

/// <summary>
/// A lock-free single-producer single-consumer ring of float samples.
/// Indices grow monotonically (long, never wraps in practice); the producer
/// owns the write index, the consumer the read index. Release on publish,
/// acquire on observe.
/// </summary>
public sealed class SpscRing
{
    private readonly float[] _buf;
    private readonly int _mask;
    private PaddedIndices _idx;

    /// <param name="capacity">Rounded up to a power of two.</param>
    public SpscRing(int capacity)
    {
        var cap = 1;
        while (cap < capacity) cap <<= 1;
        _buf = new float[cap];
        _mask = cap - 1;
    }

    public int Capacity => _mask + 1;

    /// <summary>Samples the consumer can read now.</summary>
    public int AvailableToRead() => (int)(Volatile.Read(ref _idx.Write) - _idx.Read);

    /// <summary>Room the producer has now.</summary>
    public int AvailableToWrite() => Capacity - (int)(_idx.Write - Volatile.Read(ref _idx.Read));

    /// <summary>Producer: copy up to src.Length samples in; returns how many fit.</summary>
    public int Write(ReadOnlySpan<float> src)
    {
        var w = _idx.Write;
        var r = Volatile.Read(ref _idx.Read);
        var m = Math.Min(src.Length, Capacity - (int)(w - r));
        if (m <= 0) return 0;
        var start = (int)(w & _mask);
        var first = Math.Min(m, Capacity - start);
        src[..first].CopyTo(_buf.AsSpan(start));
        if (m > first) src[first..m].CopyTo(_buf);
        Volatile.Write(ref _idx.Write, w + m);
        return m;
    }

    /// <summary>Producer: write n zeros (or as many as fit).</summary>
    public int WriteZeros(int n)
    {
        var w = _idx.Write;
        var r = Volatile.Read(ref _idx.Read);
        var m = Math.Min(n, Capacity - (int)(w - r));
        if (m <= 0) return 0;
        var start = (int)(w & _mask);
        var first = Math.Min(m, Capacity - start);
        _buf.AsSpan(start, first).Clear();
        if (m > first) _buf.AsSpan(0, m - first).Clear();
        Volatile.Write(ref _idx.Write, w + m);
        return m;
    }

    /// <summary>
    /// Producer: reserve room for up to n samples, to be filled sample by
    /// sample with <see cref="Put"/> and published once with <see cref="Commit"/>
    /// (the capture sink downmixes straight into the ring this way).
    /// Returns how many samples may be put.
    /// </summary>
    public int BeginWrite(int n)
    {
        var r = Volatile.Read(ref _idx.Read);
        return Math.Max(0, Math.Min(n, Capacity - (int)(_idx.Write - r)));
    }

    /// <summary>Producer: the i-th sample after the write index (i below BeginWrite's answer).</summary>
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public void Put(int i, float v) => _buf[(int)((_idx.Write + i) & _mask)] = v;

    /// <summary>Producer: publish m samples put since BeginWrite.</summary>
    public void Commit(int m)
    {
        if (m > 0) Volatile.Write(ref _idx.Write, _idx.Write + m);
    }

    /// <summary>Consumer: copy up to dst.Length samples out; returns how many there were.</summary>
    public int Read(Span<float> dst)
    {
        var r = _idx.Read;
        var w = Volatile.Read(ref _idx.Write);
        var m = Math.Min(dst.Length, (int)(w - r));
        if (m <= 0) return 0;
        var start = (int)(r & _mask);
        var first = Math.Min(m, Capacity - start);
        _buf.AsSpan(start, first).CopyTo(dst);
        if (m > first) _buf.AsSpan(0, m - first).CopyTo(dst[first..]);
        Volatile.Write(ref _idx.Read, r + m);
        return m;
    }

    /// <summary>Consumer: drop up to n samples.</summary>
    public int Skip(int n)
    {
        var r = _idx.Read;
        var w = Volatile.Read(ref _idx.Write);
        var m = Math.Min(n, (int)(w - r));
        if (m <= 0) return 0;
        Volatile.Write(ref _idx.Read, r + m);
        return m;
    }

    /// <summary>The two indices on their own cache lines (no false sharing between the threads).</summary>
    [StructLayout(LayoutKind.Explicit, Size = 192)]
    private struct PaddedIndices
    {
        [FieldOffset(64)] public long Write;
        [FieldOffset(128)] public long Read;
    }
}

/// <summary>
/// A float shared between threads without a lock (levels written by the TX
/// thread and read by the UI's 20 Hz poll; gains read by the render thread).
/// </summary>
public sealed class AtomicFloat
{
    private int _bits;

    public AtomicFloat(float v = 0) => _bits = BitConverter.SingleToInt32Bits(v);

    public float Load() => BitConverter.Int32BitsToSingle(Volatile.Read(ref _bits));

    public void Store(float v) => Volatile.Write(ref _bits, BitConverter.SingleToInt32Bits(v));
}

/// <summary>Atomic float cells in an int array (one per mixer slot), reachable from a real-time thread.</summary>
internal static class AtomicFloats
{
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static float Load(int[] cells, int i) => BitConverter.Int32BitsToSingle(Volatile.Read(ref cells[i]));

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void Store(int[] cells, int i, float v) => Volatile.Write(ref cells[i], BitConverter.SingleToInt32Bits(v));
}

/// <summary>
/// Monotonic time (Stopwatch: QueryPerformanceCounter on Windows, the clock
/// libneo stamps recv_mono_ns with there). Not for real-time threads' logic,
/// only for timestamps.
/// </summary>
public static class MonoClock
{
    public static ulong Nanos => (ulong)((UInt128)(ulong)Stopwatch.GetTimestamp() * 1_000_000_000UL / (ulong)Stopwatch.Frequency);

    public static double Millis => Nanos / 1e6;
}
