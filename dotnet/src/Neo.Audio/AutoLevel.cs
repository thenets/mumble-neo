// Automatic audio: the controller behind the "Automatic audio" setting. Per
// 20 ms capture frame it is told the frame's level (before gain), a speech
// probability (RNNoise on the web; null here, where an energy detector stands
// in) and the frame's peak, and it keeps a noise floor, a speech level, the
// input gain and the gate threshold.
//
// The rule it is built around: gain is never raised because the input is
// quiet. It goes up only while the user is speaking continuously and that
// speech has been measured, for at least a second, to be clearly below the
// target; and never past GainMaxDb. Silence and steady noise hold the gain;
// clipping cuts it in any state, and speech that comes in hot takes any boost
// away at once.
//
// A faithful port of web/src/audio/autoLevel.ts by way of
// macos/Sources/NeoAudio/AutoLevel.swift; AutoLevelTests carries its test
// vectors. Runs on the TX thread. Allocation-free per frame.

namespace Neo.Audio;

public static class AutoLevelTuning
{
    public const double VoicedP = 0.6;
    public const double NoiseP = 0.3;
    public const double VoicedMarginDb = 6.0;
    public const double EnergyMarginDb = 10.0;
    public const double EnergyCrestDb = 6.0;
    public const double EnergyStddevDb = 2.0;
    public const int AttemptWindow = 12;
    public const int AttemptMin = 8;
    public const int EnergyWindow = 15;
    public const int EnergyMin = 12;
    public const int SustainWindow = 25;
    public const int SustainMin = 23;
    public const double NoiseRiseDbPerS = 1.0;
    public const double NoiseStartDb = -50.0;
    public const double TargetDb = -20.0;
    public const double TargetBandDb = 4.0;
    public const double TargetSettleDb = 1.0;
    public const double GainMinDb = -12.0;
    public const double GainMaxDb = 12.0;
    public const double HotDb = 6.0;
    public const double GainUpDbPerS = 3.0;
    public const double GainDownDbPerS = 6.0;
    public const double MeasureMs = 1000.0;
    public const double NoiseCeilingDb = -50.0;
    public const double ClipPeakDb = -1.0;
    public const double ClipCutDb = 3.0;
    public const double ClipCooldownMs = 100.0;
    public const double SpeechTauMs = 1500.0;
    public const double PeakDecayDbPerS = 20.0;
    public const double GateAboveNoiseDb = 8.0;
    public const double GateBelowSpeechDb = 6.0;
    public const double GateStartMarginDb = 12.0;
    public const double GateStartMaxDb = -40.0;
    public const double GateMinDb = -60.0;
    /// <summary>Levels are analysed down to here, well under the meter's floor.</summary>
    public const double AnalysisFloorDb = -120.0;
    /// <summary>Release in automatic mode.</summary>
    public const double AutoReleaseMs = 400.0;
    /// <summary>Where the soft limiter starts bending.</summary>
    public const double LimitKnee = 0.7;
    /// <summary>The ceiling the soft limiter approaches (-1 dBFS).</summary>
    public static readonly double LimitCeiling = Math.Pow(10, ClipPeakDb / 20);
}

public readonly record struct AutoLevelState(
    // Gain applied to this frame, dB.
    double GainDb,
    // Gate threshold on the post-gain level, dBFS.
    double ThresholdDb,
    // Noise floor, after gain, dBFS.
    double NoiseDb,
    // Speech level after gain, dBFS; null until speech has been heard.
    double? SpeechDb,
    // This frame sounds like speech.
    bool Voiced,
    // The user is trying to speak (most of the last ~240 ms voiced).
    bool Attempt);

/// <summary>
/// The most recent values, oldest dropped past a limit given per push (the
/// web's push-and-shift arrays), in a fixed ring: no allocation.
/// </summary>
internal struct RecentWindow<T> where T : struct
{
    private const int Capacity = 32;
    private T[] _items;
    private int _head;
    private int _count;

    public static RecentWindow<T> Create() => new() { _items = new T[Capacity] };

    public readonly int Count => _count;

    /// <summary>The i-th item, oldest first.</summary>
    public readonly T this[int i] => _items[(_head + i) % Capacity];

    public void Push(T v, int max)
    {
        _items[(_head + _count) % Capacity] = v;
        _count++;
        while (_count > max)
        {
            _head = (_head + 1) % Capacity;
            _count--;
        }
    }

    public void Clear()
    {
        _head = 0;
        _count = 0;
    }
}

public sealed class AutoLevel
{
    private const double PerFrameS = GateLevels.FrameMs / 1000;
    private static readonly double SpeechAlpha = 1 - Math.Exp(-GateLevels.FrameMs / AutoLevelTuning.SpeechTauMs);

    private double _gain;
    private double _noise = AutoLevelTuning.NoiseStartDb;
    private double? _speech;
    private double _peak = AutoLevelTuning.AnalysisFloorDb;
    private double _voicedMs;
    private double _clipCooldownMs;
    /// <summary>+1 raising, -1 lowering, 0 holding.</summary>
    private int _correcting;
    private RecentWindow<bool> _history = RecentWindow<bool>.Create();
    private RecentWindow<double> _levels = RecentWindow<double>.Create();
    private RecentWindow<bool> _sustain = RecentWindow<bool>.Create();
    private AutoLevelState _last;

    public AutoLevel(double startGainDb = 0)
    {
        _gain = Clamp(startGainDb, AutoLevelTuning.GainMinDb, AutoLevelTuning.GainMaxDb);
        _last = Snapshot(false, false);
    }

    /// <summary>Start over for another device, keeping nothing but its learned gain.</summary>
    public void Reset(double startGainDb = 0)
    {
        _gain = Clamp(startGainDb, AutoLevelTuning.GainMinDb, AutoLevelTuning.GainMaxDb);
        _noise = AutoLevelTuning.NoiseStartDb;
        _speech = null;
        _peak = AutoLevelTuning.AnalysisFloorDb;
        _voicedMs = 0;
        _clipCooldownMs = 0;
        _correcting = 0;
        _history.Clear();
        _levels.Clear();
        _sustain.Clear();
        _last = Snapshot(false, false);
    }

    /// <summary>
    /// One frame. <paramref name="db"/> is its RMS level and
    /// <paramref name="peakDb"/> its peak, both dBFS before gain;
    /// <paramref name="p"/> is a speech probability, or null (an energy
    /// detector stands in). <paramref name="clip"/> is the capture's own clipping flag.
    /// </summary>
    public AutoLevelState Analyse(double db, double? p, double peakDb, bool clip = false)
    {
        var energy = p is null;
        var crest = peakDb - db;

        bool voiced;
        bool attempt;
        if (p is { } prob)
        {
            voiced = prob >= AutoLevelTuning.VoicedP && db >= _noise + AutoLevelTuning.VoicedMarginDb;
            _history.Push(voiced, AutoLevelTuning.AttemptWindow);
            attempt = CountTrue(_history) >= AutoLevelTuning.AttemptMin;
        }
        else
        {
            voiced = db >= _noise + AutoLevelTuning.EnergyMarginDb && crest >= AutoLevelTuning.EnergyCrestDb;
            _history.Push(db >= _noise + AutoLevelTuning.EnergyMarginDb, AutoLevelTuning.EnergyWindow);
            _levels.Push(db, AutoLevelTuning.EnergyWindow);
            attempt = CountTrue(_history) >= AutoLevelTuning.EnergyMin && Stddev(_levels) >= AutoLevelTuning.EnergyStddevDb
                && crest >= AutoLevelTuning.EnergyCrestDb;
        }

        // Noise floor: only from frames that are not speech. Down at once, up slowly.
        var quiet = energy ? !attempt : p!.Value < AutoLevelTuning.NoiseP;
        if (quiet)
        {
            _noise = db < _noise ? db : Math.Min(db, _noise + AutoLevelTuning.NoiseRiseDbPerS * PerFrameS);
        }

        // Speech level and peak.
        _sustain.Push(voiced, AutoLevelTuning.SustainWindow);
        var sustained = CountTrue(_sustain) >= AutoLevelTuning.SustainMin;
        _peak = Math.Max(peakDb, _peak - AutoLevelTuning.PeakDecayDbPerS * PerFrameS);
        if (attempt && voiced)
        {
            _voicedMs += GateLevels.FrameMs;
            if (sustained || _speech is null || db > _speech.Value)
            {
                _speech = _speech is { } s ? s + SpeechAlpha * (db - s) : db;
            }
        }

        // Gain.
        _clipCooldownMs = Math.Max(0, _clipCooldownMs - GateLevels.FrameMs);
        if (_gain > 0 && db + _gain > AutoLevelTuning.TargetDb + AutoLevelTuning.HotDb)
        {
            _gain = Math.Max(0, AutoLevelTuning.TargetDb + AutoLevelTuning.HotDb - db);
            _correcting = 0;
        }
        if ((clip || peakDb + _gain >= AutoLevelTuning.ClipPeakDb) && _clipCooldownMs == 0)
        {
            _gain = Math.Max(AutoLevelTuning.GainMinDb, _gain - AutoLevelTuning.ClipCutDb);
            _clipCooldownMs = AutoLevelTuning.ClipCooldownMs;
            _correcting = 0;
        }
        else if (attempt && voiced && _speech is { } speech)
        {
            Steer(speech + _gain, speech, sustained);
        }
        _last = Snapshot(voiced, attempt);
        return _last;
    }

    private void Steer(double level, double speech, bool sustained)
    {
        if (_correcting == 1 && !sustained) return;
        if (_correcting == 0)
        {
            if (level < AutoLevelTuning.TargetDb - AutoLevelTuning.TargetBandDb && _voicedMs >= AutoLevelTuning.MeasureMs && sustained)
            {
                _correcting = 1;
            }
            else if (level > AutoLevelTuning.TargetDb + AutoLevelTuning.TargetBandDb)
            {
                _correcting = -1;
            }
        }
        if (_correcting == 1)
        {
            // Never so far that the room would be boosted over NoiseCeilingDb.
            var ceiling = Math.Min(AutoLevelTuning.GainMaxDb, AutoLevelTuning.NoiseCeilingDb - _noise);
            var next = Math.Min(Math.Min(ceiling, _gain + AutoLevelTuning.GainUpDbPerS * PerFrameS),
                AutoLevelTuning.TargetDb - AutoLevelTuning.TargetSettleDb - speech);
            if (next > _gain) _gain = next;
            if (_gain >= ceiling || speech + _gain >= AutoLevelTuning.TargetDb - AutoLevelTuning.TargetSettleDb - 1e-9) _correcting = 0;
        }
        else if (_correcting == -1)
        {
            _gain = Math.Max(Math.Max(AutoLevelTuning.GainMinDb, _gain - AutoLevelTuning.GainDownDbPerS * PerFrameS),
                AutoLevelTuning.TargetDb + AutoLevelTuning.TargetSettleDb - speech);
            if (_gain == AutoLevelTuning.GainMinDb || speech + _gain <= AutoLevelTuning.TargetDb + AutoLevelTuning.TargetSettleDb + 1e-9)
            {
                _correcting = 0;
            }
        }
    }

    private AutoLevelState Snapshot(bool voiced, bool attempt)
    {
        var g = _gain;
        var noise = _noise + g;
        double? speech = _speech is { } s ? s + g : null;
        double threshold;
        if (speech is { } sp)
        {
            // Speech has to get through, so the cap under speech wins over the margin over the floor.
            var mid = (noise + sp) / 2;
            threshold = Math.Min(sp - AutoLevelTuning.GateBelowSpeechDb,
                Math.Max(Math.Max(noise + AutoLevelTuning.GateAboveNoiseDb, mid), AutoLevelTuning.GateMinDb));
        }
        else
        {
            threshold = Clamp(noise + AutoLevelTuning.GateStartMarginDb, AutoLevelTuning.GateMinDb, AutoLevelTuning.GateStartMaxDb);
        }
        return new AutoLevelState(g, threshold, noise, speech, voiced, attempt);
    }

    /// <summary>The last frame's state (the initial one before any frame).</summary>
    public AutoLevelState State() => _last;

    /// <summary>The gain now, dB (what a device remembers).</summary>
    public double GainDb => _gain;

    private static double Clamp(double v, double lo, double hi) => Math.Min(hi, Math.Max(lo, v));

    private static int CountTrue(in RecentWindow<bool> w)
    {
        var n = 0;
        for (var i = 0; i < w.Count; i++)
        {
            if (w[i]) n++;
        }
        return n;
    }

    private static double Stddev(in RecentWindow<double> w)
    {
        if (w.Count < 2) return 0;
        var sum = 0.0;
        for (var i = 0; i < w.Count; i++) sum += w[i];
        var mean = sum / w.Count;
        var v = 0.0;
        for (var i = 0; i < w.Count; i++) v += (w[i] - mean) * (w[i] - mean);
        return Math.Sqrt(v / w.Count);
    }

    // Frame helpers.

    /// <summary>RMS of a frame in dBFS, floored at AnalysisFloorDb: what Analyse takes.</summary>
    public static double AnalysisDb(ReadOnlySpan<float> pcm)
    {
        var sum = 0.0;
        foreach (var v in pcm) sum += (double)v * v;
        var rms = pcm.IsEmpty ? 0 : Math.Sqrt(sum / pcm.Length);
        return rms <= 0 ? AutoLevelTuning.AnalysisFloorDb : Math.Max(AutoLevelTuning.AnalysisFloorDb, 20 * Math.Log10(rms));
    }

    /// <summary>Peak of a frame in dBFS, floored at AnalysisFloorDb.</summary>
    public static double FramePeakDb(ReadOnlySpan<float> pcm)
    {
        var peak = 0f;
        foreach (var v in pcm)
        {
            if (Math.Abs(v) > peak) peak = Math.Abs(v);
        }
        return peak <= 0 ? AutoLevelTuning.AnalysisFloorDb : Math.Max(AutoLevelTuning.AnalysisFloorDb, 20 * Math.Log10(peak));
    }

    /// <summary>
    /// Apply gain in place, ramping from <paramref name="fromDb"/> to
    /// <paramref name="gainDb"/> across the frame so a step does not click,
    /// then a soft-knee limiter: samples under LimitKnee are untouched, louder
    /// ones bend toward LimitCeiling and never reach it.
    /// </summary>
    public static void ApplyGain(Span<float> pcm, double gainDb, double? fromDb = null)
    {
        var from = fromDb ?? gainDb;
        if (gainDb == 0 && from == 0) return;
        var g1 = Math.Pow(10, gainDb / 20);
        var g0 = Math.Pow(10, from / 20);
        var n = pcm.Length;
        for (var i = 0; i < n; i++)
        {
            var g = g0 + (g1 - g0) * (i + 1) / n;
            pcm[i] = (float)SoftClip.Limit(pcm[i] * g);
        }
    }
}

/// <summary>The soft-knee limiter shared by ApplyGain and the output mixer.</summary>
public static class SoftClip
{
    private const double Knee = AutoLevelTuning.LimitKnee;
    private static readonly double Span = AutoLevelTuning.LimitCeiling - AutoLevelTuning.LimitKnee;
    private static readonly float SpanF = (float)Span;
    private const float KneeF = (float)Knee;

    public static double Limit(double y)
    {
        var a = Math.Abs(y);
        if (a <= Knee) return y;
        var bent = Knee + Span * Math.Tanh((a - Knee) / Span);
        return y < 0 ? -bent : bent;
    }

    /// <summary>Float version for the render thread (no double round trip needed).</summary>
    public static float Limit(float y)
    {
        var a = MathF.Abs(y);
        if (a <= KneeF) return y;
        var bent = KneeF + SpanF * MathF.Tanh((a - KneeF) / SpanF);
        return y < 0 ? -bent : bent;
    }
}
