// Packet loss concealment for the playout buffer: covers render-time
// underruns (the queue ran dry mid-spurt) and any loss mark the decoder could
// not cover. Find the pitch period of the last audio played, take a ~10 ms
// segment that is a whole number of periods, and repeat it with a linearly
// decaying gain. After PlcTuning.MaxMs the output is silence.
//
// (Lost packets themselves are concealed by Opus first, with in-band FEC or
// opus_decode(NULL), in the receive pipeline; this is the second line, as on
// the web.)
//
// A faithful port of web/src/audio/plc.ts by way of
// macos/Sources/NeoAudio/PLC.swift. Allocation-free after construction.

namespace Neo.Audio;

public static class PlcTuning
{
    /// <summary>Concealment lasts at most this long per loss event, then silence.</summary>
    public const int MaxMs = 60;
    public const int MaxSamples = MaxMs * 48_000 / 1000;
}

public sealed class Concealer
{
    private const int FrameLen = 960;
    /// <summary>History kept for pitch search: the last two frames (40 ms).</summary>
    private const int Hist = FrameLen * 2;
    /// <summary>Target segment length, ~10 ms.</summary>
    private const int Segment = 48_000 / 100;
    /// <summary>Pitch search on a 4x decimated signal (12 kHz).</summary>
    private const int Decimate = 4;
    private const int MinLag = 30;  // 2.5 ms at 12 kHz (400 Hz)
    private const int MaxLag = 180; // 15 ms at 12 kHz (67 Hz)
    private const int CorrWindow = 240; // 20 ms at 12 kHz
    /// <summary>Below this normalized correlation the signal is treated as unvoiced.</summary>
    private const float VoicedCorr = 0.3f;

    private readonly float[] _hist = new float[Hist];
    private readonly float[] _dec = new float[Hist / Decimate];
    private int _filled;
    private int _segStart;
    private int _segLen = Segment;
    private int _k;
    private bool _active;

    /// <summary>Forget the history (new talk spurt).</summary>
    public void Reset()
    {
        Array.Clear(_hist);
        _filled = 0;
        _active = false;
        _k = 0;
    }

    /// <summary>Record a frame of real audio that is about to be played.</summary>
    public void Remember(ReadOnlySpan<float> frame)
    {
        var n = Math.Min(frame.Length, Hist);
        // Shift the history left by n, then append the frame's last n samples.
        _hist.AsSpan(n).CopyTo(_hist);
        frame[(frame.Length - n)..].CopyTo(_hist.AsSpan(Hist - n));
        _filled = Math.Min(Hist, _filled + n);
        _active = false;
    }

    /// <summary>Concealment is in progress (Begin was called since the last Remember).</summary>
    public bool Concealing => _active;

    /// <summary>The current loss event has run past MaxMs and only gives silence now.</summary>
    public bool Exhausted => _active && _k >= PlcTuning.MaxSamples;

    /// <summary>Start (or continue) concealing after the last remembered frame.</summary>
    public void Begin()
    {
        if (_active) return;
        _active = true;
        _k = 0;
        var period = _filled >= Hist ? Pitch() : 0;
        var len = Segment;
        if (period > 0)
        {
            len = period * Math.Max(1, (int)Math.Round((double)Segment / period, MidpointRounding.AwayFromZero));
        }
        _segLen = Math.Min(len, Hist);
        _segStart = Hist - _segLen;
    }

    /// <summary>One concealed sample. Call Begin first.</summary>
    public float Next()
    {
        var k = _k;
        if (k >= PlcTuning.MaxSamples) return 0;
        _k = k + 1;
        if (_filled == 0) return 0;
        var gain = 1 - (float)k / PlcTuning.MaxSamples;
        return _hist[_segStart + (k % _segLen)] * gain;
    }

    /// <summary>Fill the span with concealment.</summary>
    public void Fill(Span<float> output)
    {
        for (var i = 0; i < output.Length; i++) output[i] = Next();
    }

    /// <summary>Pitch period in 48 kHz samples, or 0 when the history is unvoiced.</summary>
    private int Pitch()
    {
        const int m = Hist / Decimate;
        for (var i = 0; i < m; i++)
        {
            var j = i * Decimate;
            _dec[i] = (_hist[j] + _hist[j + 1] + _hist[j + 2] + _hist[j + 3]) * 0.25f;
        }
        const int end = m;
        const int start = end - CorrWindow;
        var energy = 0f;
        for (var i = start; i < end; i++) energy += _dec[i] * _dec[i];
        if (energy < 1e-9f) return 0;
        var best = 0f;
        var bestLag = 0;
        for (var lag = MinLag; lag <= MaxLag; lag++)
        {
            var corr = 0f;
            var lagEnergy = 0f;
            for (var i = start; i < end; i++)
            {
                var y = _dec[i - lag];
                corr += _dec[i] * y;
                lagEnergy += y * y;
            }
            if (lagEnergy < 1e-12f) continue;
            var norm = corr / MathF.Sqrt(energy * lagEnergy);
            if (norm > best)
            {
                best = norm;
                bestLag = lag;
            }
        }
        return best >= VoicedCorr ? bestLag * Decimate : 0;
    }
}
