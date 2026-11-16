// Streaming fractional linear resamplers (port of web/src/audio/resample.ts
// by way of macos/Sources/NeoAudio/Resample.swift). Two small jobs: the TX
// thread converts the input device's rate to the 48 kHz Opus wants, and the
// playout buffer stretches 48 kHz to the output rate, by at most +-0.5 %
// more to follow clock drift. Both are voice, band-limited by Opus anyway.
// Allocation-free.

namespace Neo.Audio;

/// <summary>Receives a push resampler's output, one sample at a time.</summary>
public interface ISampleSink
{
    void Write(float sample);
}

/// <summary>Gives a pull resampler its input, one sample at a time.</summary>
public interface ISampleSource
{
    float Next();
}

/// <summary>
/// Push resampler: the producer hands over input samples and the resampler
/// writes however many output samples they make. Step is input samples per
/// output sample (inputRate / outputRate).
/// </summary>
public struct PushResampler
{
    public double Step;
    private float _prev;
    /// <summary>Position of the next output, in input samples after _prev.</summary>
    private double _pos;

    public PushResampler(double step = 1)
    {
        Step = step;
        _prev = 0;
        _pos = 0;
    }

    public void Reset()
    {
        _prev = 0;
        _pos = 0;
    }

    /// <summary>Feed input; the sink receives each output sample.</summary>
    public void Push<TSink>(ReadOnlySpan<float> input, TSink sink) where TSink : ISampleSink
    {
        var prev = _prev;
        var pos = _pos;
        var step = Step;
        foreach (var x in input)
        {
            while (pos < 1)
            {
                sink.Write((float)(prev + (double)(x - prev) * pos));
                pos += step;
            }
            pos -= 1;
            prev = x;
        }
        _prev = prev;
        _pos = pos;
    }
}

/// <summary>
/// Pull resampler: the consumer asks for n output samples and the resampler
/// pulls as many input samples as it needs from the source. Step is input
/// samples consumed per output sample; it may change between calls.
/// </summary>
public struct PullResampler
{
    public double Step;
    private float _a;
    private float _b;
    private double _frac;

    public PullResampler(double step = 1)
    {
        Step = step;
        _a = 0;
        _b = 0;
        _frac = 0;
    }

    public void Reset()
    {
        _a = 0;
        _b = 0;
        _frac = 0;
    }

    public void Read<TSource>(Span<float> output, TSource source) where TSource : ISampleSource
    {
        var a = _a;
        var b = _b;
        var frac = _frac;
        var step = Step;
        for (var i = 0; i < output.Length; i++)
        {
            output[i] = (float)(a + ((double)b - a) * frac);
            frac += step;
            while (frac >= 1)
            {
                frac -= 1;
                a = b;
                b = source.Next();
            }
        }
        _a = a;
        _b = b;
        _frac = frac;
    }
}
