// Test and diagnostics helpers: a Goertzel tone detector, a sine source and
// a WAV writer/reader (NEO_TEST_TONE_HZ, NEO_TEST_RECORD, the loopback
// self-test, the virtual device). Port of macos/Sources/NeoAudio/Diagnostics.swift.

using System.Buffers.Binary;
using System.Text;

namespace Neo.Audio;

public static class Goertzel
{
    /// <summary>
    /// Power of freq in samples (normalised so a full-scale sine of that
    /// frequency gives ~0.25, i.e. amplitude^2 / 4).
    /// </summary>
    public static double Power(ReadOnlySpan<float> x, double freq, double rate)
    {
        var n = x.Length;
        if (n == 0) return 0;
        // The exact frequency, not the nearest DFT bin: no leakage loss for a
        // tone that is not a whole number of cycles in the window.
        var w = 2 * Math.PI * freq / rate;
        var coeff = 2 * Math.Cos(w);
        double s1 = 0, s2 = 0;
        foreach (var v in x)
        {
            var s0 = v + coeff * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        var p = s1 * s1 + s2 * s2 - coeff * s1 * s2;
        return p / ((double)n * n);
    }

    /// <summary>
    /// Ratio of the tone's power to the total power (1 for a pure tone at
    /// freq; ~0 for silence or another frequency).
    /// </summary>
    public static double Purity(ReadOnlySpan<float> x, double freq, double rate)
    {
        var total = 0.0;
        foreach (var v in x) total += (double)v * v;
        total /= Math.Max(1, x.Length);
        if (total <= 1e-12) return 0;
        return 2 * Power(x, freq, rate) / total;
    }

    /// <summary>
    /// Mean purity over 20 ms windows: tolerant of the small pitch shifts
    /// playout drift correction makes (+-0.5 %), which a long window would
    /// resolve as "another frequency".
    /// </summary>
    public static double WindowedPurity(ReadOnlySpan<float> x, double freq, double rate, int window = 960)
    {
        var sum = 0.0;
        var n = 0;
        for (var i = 0; i + window <= x.Length; i += window)
        {
            sum += Purity(x.Slice(i, window), freq, rate);
            n++;
        }
        return n == 0 ? 0 : sum / n;
    }
}

/// <summary>A phase-continuous sine.</summary>
public struct SineSource(double freq, float amplitude = 0.3f, double rate = 48_000)
{
    public double Freq = freq;
    public float Amplitude = amplitude;
    public double Rate = rate;
    private double _phase;

    public void Fill(Span<float> output)
    {
        var step = 2 * Math.PI * Freq / Rate;
        for (var i = 0; i < output.Length; i++)
        {
            output[i] = Amplitude * (float)Math.Sin(_phase);
            _phase += step;
            if (_phase > 2 * Math.PI) _phase -= 2 * Math.PI;
        }
    }

    public float[] Next(int n)
    {
        var o = new float[n];
        Fill(o);
        return o;
    }
}

/// <summary>Writes mono 32-bit float WAV; the header's sizes are patched on close.</summary>
public sealed class WavWriter : IDisposable
{
    private readonly FileStream _stream;
    private long _dataBytes;
    private bool _closed;

    public WavWriter(string path, int rate)
    {
        Path = path;
        Rate = rate;
        _stream = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read);
        _stream.Write(Header(rate, 0));
    }

    public string Path { get; }
    public int Rate { get; }

    public void Write(ReadOnlySpan<float> samples)
    {
        if (samples.IsEmpty || _closed) return;
        Span<byte> buf = stackalloc byte[4096];
        while (!samples.IsEmpty)
        {
            var n = Math.Min(samples.Length, buf.Length / 4);
            for (var i = 0; i < n; i++) BinaryPrimitives.WriteSingleLittleEndian(buf[(i * 4)..], samples[i]);
            _stream.Write(buf[..(n * 4)]);
            _dataBytes += n * 4;
            samples = samples[n..];
        }
    }

    public void Close()
    {
        if (_closed) return;
        _closed = true;
        _stream.Seek(0, SeekOrigin.Begin);
        _stream.Write(Header(Rate, _dataBytes));
        _stream.Dispose();
    }

    public void Dispose() => Close();

    public long SamplesWritten => _dataBytes / 4;

    internal static byte[] Header(int rate, long dataBytes)
    {
        var d = new byte[44];
        Encoding.ASCII.GetBytes("RIFF").CopyTo(d, 0);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(4), (uint)(36 + dataBytes));
        Encoding.ASCII.GetBytes("WAVE").CopyTo(d, 8);
        Encoding.ASCII.GetBytes("fmt ").CopyTo(d, 12);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(16), 16);
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(20), 3); // IEEE float
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(22), 1);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(24), (uint)rate);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(28), (uint)(rate * 4));
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(32), 4);
        BinaryPrimitives.WriteUInt16LittleEndian(d.AsSpan(34), 32);
        Encoding.ASCII.GetBytes("data").CopyTo(d, 36);
        BinaryPrimitives.WriteUInt32LittleEndian(d.AsSpan(40), (uint)dataBytes);
        return d;
    }

    /// <summary>
    /// Read a WAV file: mono or the mean of its channels, as floats. Takes
    /// what this writer produces (float32) and plain 16-bit PCM (test inputs
    /// for the virtual device).
    /// </summary>
    public static (int Rate, float[] Samples) Read(string path)
    {
        var d = File.ReadAllBytes(path);
        if (d.Length < 12 || Encoding.ASCII.GetString(d, 0, 4) != "RIFF" || Encoding.ASCII.GetString(d, 8, 4) != "WAVE")
        {
            return (0, []);
        }
        int format = 0, channels = 1, rate = 0, bits = 0;
        var pos = 12;
        while (pos + 8 <= d.Length)
        {
            var id = Encoding.ASCII.GetString(d, pos, 4);
            var size = (int)BinaryPrimitives.ReadUInt32LittleEndian(d.AsSpan(pos + 4));
            var body = pos + 8;
            if (id == "fmt " && body + 16 <= d.Length)
            {
                format = BinaryPrimitives.ReadUInt16LittleEndian(d.AsSpan(body));
                channels = Math.Max(1, (int)BinaryPrimitives.ReadUInt16LittleEndian(d.AsSpan(body + 2)));
                rate = (int)BinaryPrimitives.ReadUInt32LittleEndian(d.AsSpan(body + 4));
                bits = BinaryPrimitives.ReadUInt16LittleEndian(d.AsSpan(body + 14));
                if (format == 0xFFFE && size >= 40) format = BinaryPrimitives.ReadUInt16LittleEndian(d.AsSpan(body + 24));
            }
            else if (id == "data")
            {
                var len = Math.Min(size, d.Length - body);
                return (rate, Decode(d.AsSpan(body, len), format, bits, channels));
            }
            pos = body + size + (size & 1);
        }
        return (rate, []);
    }

    private static float[] Decode(ReadOnlySpan<byte> data, int format, int bits, int channels)
    {
        var bytesPer = bits / 8;
        if (bytesPer == 0) return [];
        var frames = data.Length / (bytesPer * channels);
        var o = new float[frames];
        for (var f = 0; f < frames; f++)
        {
            var s = 0f;
            for (var c = 0; c < channels; c++)
            {
                var at = data[((f * channels + c) * bytesPer)..];
                s += (format, bits) switch
                {
                    (3, 32) => BinaryPrimitives.ReadSingleLittleEndian(at),
                    (1, 16) => BinaryPrimitives.ReadInt16LittleEndian(at) / 32768f,
                    (1, 32) => BinaryPrimitives.ReadInt32LittleEndian(at) / 2147483648f,
                    _ => 0f,
                };
            }
            o[f] = s / channels;
        }
        return o;
    }
}
