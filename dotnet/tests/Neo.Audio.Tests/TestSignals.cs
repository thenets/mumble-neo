// Shared test signals and measures (the helpers the Swift suites define at
// file scope in PlayoutTests.swift and OpusCodecTests.swift).
namespace Neo.Audio.Tests;

/// <summary>Seeded PRNG (mulberry32), bit-exact with the web test's.</summary>
internal struct Mulberry32(int seed)
{
    private uint _a = unchecked((uint)seed);

    public double Next()
    {
        unchecked
        {
            _a += 0x6d2b79f5;
            var t = _a;
            t = (t ^ (t >> 15)) * (t | 1);
            t ^= t + ((t ^ (t >> 7)) * (t | 61));
            return (t ^ (t >> 14)) / 4294967296.0;
        }
    }
}

internal static class Signals
{
    /// <summary>200 Hz is exactly four cycles per 20 ms frame, so repeating one frame is a continuous tone.</summary>
    public static readonly float[] Tone = Enumerable.Range(0, 960)
        .Select(i => (float)(0.3 * Math.Sin(2 * Math.PI * 200 * i / 48000))).ToArray();

    /// <summary>
    /// A voice-like test signal: a 140 Hz glottal-ish harmonic series with a slow
    /// pitch wobble and syllable-rate amplitude, so the encoder picks its speech
    /// (SILK/hybrid) modes, where in-band FEC lives.
    /// </summary>
    public static float[] VoiceLike(int frames, double rate = 48_000)
    {
        var n = frames * 960;
        var o = new float[n];
        var phase = 0.0;
        for (var i = 0; i < n; i++)
        {
            var t = i / rate;
            var f0 = 140 + 15 * Math.Sin(2 * Math.PI * 3 * t);
            phase += 2 * Math.PI * f0 / rate;
            var s = 0.0;
            for (var h = 1; h <= 12; h++) s += Math.Sin(h * phase) / h;
            var env = 0.55 + 0.45 * Math.Sin(2 * Math.PI * 4 * t);
            o[i] = (float)(0.18 * env * s);
        }
        return o;
    }

    public static float[] Frame(float[] x, int k) => x[(k * 960)..((k + 1) * 960)];

    public static float[] Dc(float v, int n = 960) => Enumerable.Repeat(v, n).ToArray();

    /// <summary>SNR (dB) of y against x, at the best alignment lag in 0..maxLag.</summary>
    public static (double Db, int Lag) Snr(float[] x, float[] y, int maxLag, int skip)
    {
        var best = (Db: double.NegativeInfinity, Lag: 0);
        for (var lag = 0; lag < maxLag; lag++)
        {
            double sig = 0, err = 0;
            for (var i = skip; i + lag < y.Length && i < x.Length; i++)
            {
                double a = x[i], b = y[i + lag];
                sig += a * a;
                err += (a - b) * (a - b);
            }
            var db = 10 * Math.Log10(sig / Math.Max(err, 1e-20));
            if (db > best.Db) best = (db, lag);
        }
        return best;
    }

    public static double RmsOf(ReadOnlySpan<float> a)
    {
        var s = 0.0;
        foreach (var v in a) s += (double)v * v;
        return Math.Sqrt(s / Math.Max(1, a.Length));
    }

    public static double Rms(float[] a, int from, int to) => RmsOf(a.AsSpan(from, to - from));
}
