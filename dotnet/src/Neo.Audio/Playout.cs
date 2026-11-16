// PlayoutBuffer: the adaptive jitter buffer behind each speaker. The decode
// thread pushes decoded 20 ms frames in sequence order (Reorder has put them
// in order; lost frames were concealed by Opus) and renders a steady sample
// stream at the output rate into the speaker's mixer slot.
//
// States
//   idle       nothing to play; output silence.
//   buffering  collecting frames until the queue reaches the target delay.
//   playing    consuming one frame per 20 ms.
//   draining   the spurt ended (terminator): play out what is queued, no PLC.
//
// Target delay: RFC 3550 interarrival jitter J (EWMA, gain 1/16) of arrival
// time versus sequence time. target = clamp(20 + 3J + boost, min, max)
// rounded up to whole frames; every underrun adds 20 ms to boost, and 10 s
// without one takes 10 ms back.
//
// Underrun: concealment (PLC.cs) covers up to 60 ms, then silence, while
// the buffer refills; the first real frame is crossfaded in over 2.5 ms. A gap
// of more than a second with no terminator ends the spurt.
//
// Clock drift: a fractional linear resampler consumes input at
// 48000/outputRate x adj, where adj is 1.005 or 0.995 when the lowest queue
// level over the last second sits clearly above or below where it should be.
// Bursts that push the queue past 2x target are trimmed by dropping the
// lowest-energy queued frames, crossfading across the splice.
//
// A faithful port of web/src/audio/playout.ts (mono only) by way of
// macos/Sources/NeoAudio/Playout.swift; PlayoutTests carries its test
// vectors. Allocation-free after construction.

namespace Neo.Audio;

public enum PlayoutState
{
    Idle,
    Buffering,
    Playing,
    Draining,
}

public record struct PlayoutStats
{
    public PlayoutStats() { }

    public PlayoutState State { get; set; } = PlayoutState.Idle;
    /// <summary>Audio queued ahead of the play head, ms.</summary>
    public double BufferedMs { get; set; }
    public double TargetMs { get; set; } = PlayoutTuning.DefaultMinMs;
    /// <summary>RFC 3550 interarrival jitter estimate, ms.</summary>
    public double JitterMs { get; set; }
    public int Underruns { get; set; }
    /// <summary>Audio produced by concealment or gap silence, ms (cumulative).</summary>
    public double ConcealedMs { get; set; }
    /// <summary>Frames dropped as late or duplicate.</summary>
    public int Late { get; set; }
    /// <summary>Frames dropped to cut excess delay.</summary>
    public int Dropped { get; set; }
    /// <summary>Real frames played.</summary>
    public int FramesPlayed { get; set; }
    /// <summary>Current drift adjustment (1, 1.005 or 0.995).</summary>
    public double Adjust { get; set; } = 1;
}

public static class PlayoutTuning
{
    public const int FrameSamples = 960;
    public const double SampleRate = 48_000.0;
    public const double FrameMs = 20.0;
    public const double DefaultMinMs = 40.0;
    public const double DefaultMaxMs = 300.0;
    /// <summary>Each underrun raises the target by this much...</summary>
    public const double UnderrunBoostMs = 20.0;
    /// <summary>...and this much of the boost is taken back per DecayAfterMs without one.</summary>
    public const double BoostDecayMs = 10.0;
    public const double DecayAfterMs = 10_000.0;
    /// <summary>A mid-spurt gap longer than this with no terminator ends the spurt.</summary>
    public const double GapGiveUpMs = 1000.0;
    /// <summary>Drift adjustment applied while the queue is off its setpoint.</summary>
    public const double DriftAdjust = 0.005;
}

public sealed class PlayoutBuffer
{
    private const int Pool = 64;
    private const int Xfade = 120; // 2.5 ms
    /// <summary>Sequence gaps of up to this many frames are filled with lost marks.</summary>
    private const int MaxGapFrames = 10;
    private const byte KindPcm = 1;
    private const byte KindLost = 2;
    private const int N = PlayoutTuning.FrameSamples;

    private enum Segment
    {
        Silence,
        Real,
        Conceal,
    }

    private double _outputRate;
    private double _minMs = PlayoutTuning.DefaultMinMs;
    private double _maxMs = PlayoutTuning.DefaultMaxMs;

    // Frame pool and queue (ring of pool slot indices, oldest first).
    private readonly float[] _frames = new float[Pool * N];
    private readonly byte[] _kind = new byte[Pool];
    private readonly float[] _energy = new float[Pool];
    private readonly int[] _ring = new int[Pool];
    private int _head;
    private int _count;
    private readonly int[] _free = new int[Pool];
    private int _freeCount;

    // The 20 ms segment being played: _cur[_curOff .. _curOff + N).
    private float[] _cur;
    private int _curOff;
    private int _curSlot = -1;
    private Segment _curKind = Segment.Silence;
    private int _curPos = N;
    private readonly float[] _scratch = new float[N];
    private readonly float[] _zeros = new float[N];

    private readonly Concealer _plc = new();
    private PullResampler _resampler = new(1);
    private readonly Source _source;

    private PlayoutState _st = PlayoutState.Idle;
    private bool _ended;
    private double _now;

    private ushort _lastSeq;
    private bool _seqValid;

    private double _jitter;
    private double _prevArrival;
    private ushort _prevSeq;
    private bool _jitterValid;

    private double _boost;
    private bool _inUnderrun;
    private double _underrunAt;
    private double _cleanSince;

    private double _adj = 1;
    private double _winMin = double.PositiveInfinity;
    private int _winSamples;

    private PlayoutStats _s = new();

    public PlayoutBuffer(double outputRate, double minMs = PlayoutTuning.DefaultMinMs, double maxMs = PlayoutTuning.DefaultMaxMs)
    {
        for (var i = 0; i < Pool; i++) _free[i] = Pool - 1 - i;
        _freeCount = Pool;
        _cur = _zeros;
        _source = new Source(this);
        _outputRate = outputRate;
        Configure(minMs, maxMs);
    }

    /// <summary>Bounds of the target delay, ms.</summary>
    public void Configure(double minMs, double maxMs)
    {
        var lo = Math.Max(PlayoutTuning.FrameMs, Math.Ceiling(minMs / PlayoutTuning.FrameMs) * PlayoutTuning.FrameMs);
        var hi = Math.Max(lo, Math.Floor(maxMs / PlayoutTuning.FrameMs) * PlayoutTuning.FrameMs);
        _minMs = lo;
        _maxMs = hi;
    }

    /// <summary>The output device's rate changed (engine rebuilt).</summary>
    public void SetOutputRate(double rate) => _outputRate = rate;

    public PlayoutState State => _st;

    /// <summary>Nothing to play and nothing playing: rendering would only give zeros.</summary>
    public bool IsSilent => _st == PlayoutState.Idle && _curKind == Segment.Silence;

    /// <summary>Current target delay, ms (a whole number of frames).</summary>
    public double TargetMs
    {
        get
        {
            var b = PlayoutTuning.FrameMs + 3 * _jitter + _boost;
            var t = Math.Ceiling(b / PlayoutTuning.FrameMs - 1e-9) * PlayoutTuning.FrameMs;
            return Math.Min(_maxMs, Math.Max(_minMs, t));
        }
    }

    /// <summary>Audio queued ahead of the play head, ms.</summary>
    public double BufferedMs
    {
        get
        {
            var samples = _count * N;
            if (_curKind != Segment.Silence) samples += N - _curPos;
            return samples * 1000 / PlayoutTuning.SampleRate;
        }
    }

    /// <summary>Decoded audio (up to 960 mono samples) for sequence seq arrived at nowMs.</summary>
    public void PushPcm(ushort seq, ReadOnlySpan<float> pcm, double nowMs)
    {
        if (!Accept(seq, nowMs)) return;
        UpdateJitter(seq, nowMs);
        var slot = Alloc();
        var frame = _frames.AsSpan(slot * N, N);
        var m = Math.Min(pcm.Length, N);
        var e = 0f;
        for (var i = 0; i < m; i++)
        {
            var v = pcm[i];
            frame[i] = v;
            e += v * v;
        }
        if (m < N) frame[m..].Clear();
        _kind[slot] = KindPcm;
        _energy[slot] = e / N;
        Enqueue(slot);
        Trim();
    }

    /// <summary>Sequence seq is known lost: queue a concealment slot.</summary>
    public void PushLost(ushort seq, double nowMs)
    {
        if (_st == PlayoutState.Idle) return; // nothing to conceal against
        if (!Accept(seq, nowMs)) return;
        QueueLost();
        Trim();
    }

    /// <summary>The talk spurt ended (terminator).</summary>
    public void End()
    {
        _ended = true;
        _seqValid = false;
        _jitterValid = false;
        if (_st == PlayoutState.Playing) _st = PlayoutState.Draining;
        else if (_st == PlayoutState.Buffering && _count == 0) GoIdle();
    }

    /// <summary>Drop all buffered audio. Jitter and target history are kept.</summary>
    public void Reset()
    {
        while (_count > 0) Release(Dequeue());
        if (_curSlot >= 0) Release(_curSlot);
        _curSlot = -1;
        GoIdle();
    }

    /// <summary>Render output.Length samples at the output rate.</summary>
    public void Render(Span<float> output, double nowMs)
    {
        _now = nowMs;
        if (IsSilent)
        {
            output.Clear();
            return;
        }
        // While buffering, start as soon as the queue is ready instead of at the
        // end of the current 20 ms of silence or concealment.
        if (_st == PlayoutState.Buffering && _curKind != Segment.Real && Ready()) _curPos = N;
        _resampler.Step = PlayoutTuning.SampleRate / _outputRate * _adj;
        _resampler.Read(output, _source);
        Control(output.Length, nowMs);
    }

    /// <summary>Current statistics.</summary>
    public PlayoutStats Stats()
    {
        _s.State = _st;
        _s.BufferedMs = BufferedMs;
        _s.TargetMs = TargetMs;
        _s.JitterMs = _jitter;
        _s.Adjust = _adj;
        return _s;
    }

    /// <summary>The sample source the resampler pulls at 48 kHz.</summary>
    private sealed class Source(PlayoutBuffer p) : ISampleSource
    {
        public float Next() => p.NextSample();
    }

    private float NextSample()
    {
        if (_curPos >= N) Advance();
        var v = _cur[_curOff + _curPos];
        _curPos++;
        return v;
    }

    private bool Accept(ushort seq, double nowMs)
    {
        if (_st == PlayoutState.Idle)
        {
            _st = PlayoutState.Buffering;
            _ended = false;
            _seqValid = false;
            _plc.Reset();
            ResetWindow();
        }
        else if (_ended)
        {
            // A new spurt after a terminator.
            _ended = false;
            _seqValid = false;
            if (_st == PlayoutState.Draining) _st = PlayoutState.Playing;
        }
        if (_seqValid)
        {
            var d = Seq.Diff(_lastSeq, seq);
            // Within MaxGapFrames either way: the same timeline. Further off,
            // the sender restarted its sequence: just carry on.
            if (d <= 0 && d >= -2 * MaxGapFrames)
            {
                _s.Late++;
                return false;
            }
            var gap = (int)Math.Round(d / 2.0, MidpointRounding.AwayFromZero) - 1;
            if (d > 0 && gap > 0 && gap <= MaxGapFrames)
            {
                for (var i = 0; i < gap; i++) QueueLost();
            }
        }
        _lastSeq = seq;
        _seqValid = true;
        _now = nowMs;
        return true;
    }

    private void UpdateJitter(ushort seq, double nowMs)
    {
        if (_jitterValid)
        {
            var dseq = Seq.Diff(_prevSeq, seq);
            if (dseq > 0 && dseq <= 2 * MaxGapFrames)
            {
                var d = nowMs - _prevArrival - dseq * PlayoutTuning.FrameMs / 2;
                _jitter += (Math.Abs(d) - _jitter) / 16;
            }
        }
        _prevArrival = nowMs;
        _prevSeq = seq;
        _jitterValid = true;
    }

    private void QueueLost()
    {
        var slot = Alloc();
        _kind[slot] = KindLost;
        _energy[slot] = -1;
        Enqueue(slot);
    }

    private int Alloc()
    {
        if (_freeCount == 0) DropLowest(true);
        _freeCount--;
        return _free[_freeCount];
    }

    private void Release(int slot)
    {
        _free[_freeCount] = slot;
        _freeCount++;
    }

    private void Enqueue(int slot)
    {
        _ring[(_head + _count) % Pool] = slot;
        _count++;
    }

    private int Dequeue()
    {
        var slot = _ring[_head];
        _head = (_head + 1) % Pool;
        _count--;
        return slot;
    }

    /// <summary>Cut excess delay after a burst.</summary>
    private void Trim()
    {
        var limit = 2 * TargetMs;
        while (_count > 1 && BufferedMs > limit) DropLowest(false);
    }

    /// <summary>
    /// Drop the lowest-energy queued frame that has a successor (lost marks
    /// score -1, so they go first), crossfading the successor's start from the
    /// dropped frame's start. any also allows the newest frame.
    /// </summary>
    private void DropLowest(bool any)
    {
        var last = any ? _count : _count - 1;
        if (last <= 0) return;
        var best = 0;
        var bestE = float.PositiveInfinity;
        for (var i = 0; i < last; i++)
        {
            var e = _energy[_ring[(_head + i) % Pool]];
            if (e < bestE)
            {
                bestE = e;
                best = i;
            }
        }
        var slot = _ring[(_head + best) % Pool];
        if (best + 1 < _count)
        {
            var nextSlot = _ring[(_head + best + 1) % Pool];
            if (_kind[slot] == KindPcm && _kind[nextSlot] == KindPcm)
            {
                var from = slot * N;
                var to = nextSlot * N;
                for (var i = 0; i < Xfade; i++)
                {
                    var w = (float)(i + 1) / (Xfade + 1);
                    _frames[to + i] = _frames[to + i] * w + _frames[from + i] * (1 - w);
                }
            }
        }
        for (var i = best; i < _count - 1; i++) _ring[(_head + i) % Pool] = _ring[(_head + i + 1) % Pool];
        _count--;
        Release(slot);
        _s.Dropped++;
        ResetWindow();
    }

    /// <summary>Enough is queued to start (or resume) playing.</summary>
    private bool Ready() => _count > 0 && (_count * PlayoutTuning.FrameMs >= TargetMs || _ended);

    /// <summary>Pick the next 20 ms segment. Called when the current one is used up.</summary>
    private void Advance()
    {
        if (_curSlot >= 0)
        {
            Release(_curSlot);
            _curSlot = -1;
        }
        _curPos = 0;
        switch (_st)
        {
            case PlayoutState.Idle:
                SetSilence();
                break;
            case PlayoutState.Buffering:
                if (Ready())
                {
                    if (_inUnderrun)
                    {
                        _inUnderrun = false;
                        _s.Underruns++;
                        _boost = Math.Min(_maxMs, _boost + PlayoutTuning.UnderrunBoostMs);
                        _cleanSince = _now;
                    }
                    _st = _ended ? PlayoutState.Draining : PlayoutState.Playing;
                    ResetWindow();
                    Take();
                    return;
                }
                if (_inUnderrun && _now - _underrunAt > PlayoutTuning.GapGiveUpMs)
                {
                    // The sender stopped without a terminator reaching us.
                    _inUnderrun = false;
                    if (_count > 0)
                    {
                        _ended = true;
                        _st = PlayoutState.Draining;
                        Take();
                    }
                    else
                    {
                        GoIdle();
                    }
                    return;
                }
                if (_inUnderrun) Conceal();
                else SetSilence();
                break;
            case PlayoutState.Playing:
            case PlayoutState.Draining:
                if (_count > 0)
                {
                    Take();
                    return;
                }
                if (_ended)
                {
                    GoIdle();
                    return;
                }
                _inUnderrun = true;
                _underrunAt = _now;
                _st = PlayoutState.Buffering;
                Conceal();
                break;
        }
    }

    /// <summary>Play the head of the queue.</summary>
    private void Take()
    {
        var slot = Dequeue();
        if (_kind[slot] == KindLost)
        {
            Release(slot);
            Conceal();
            return;
        }
        var off = slot * N;
        if (_plc.Concealing)
        {
            for (var i = 0; i < Xfade; i++)
            {
                var w = (float)(i + 1) / (Xfade + 1);
                _frames[off + i] = _frames[off + i] * w + _plc.Next() * (1 - w);
            }
        }
        _plc.Remember(_frames.AsSpan(off, N));
        _cur = _frames;
        _curOff = off;
        _curSlot = slot;
        _curKind = Segment.Real;
        _s.FramesPlayed++;
    }

    private void Conceal()
    {
        _plc.Begin();
        _plc.Fill(_scratch);
        _cur = _scratch;
        _curOff = 0;
        _curKind = Segment.Conceal;
        _s.ConcealedMs += PlayoutTuning.FrameMs;
    }

    private void SetSilence()
    {
        _cur = _zeros;
        _curOff = 0;
        _curKind = Segment.Silence;
    }

    private void GoIdle()
    {
        _st = PlayoutState.Idle;
        _ended = false;
        _inUnderrun = false;
        _seqValid = false;
        _jitterValid = false;
        _plc.Reset();
        ResetWindow();
        if (_curKind == Segment.Conceal) SetSilence();
    }

    private void ResetWindow()
    {
        _winMin = double.PositiveInfinity;
        _winSamples = 0;
        _adj = 1;
    }

    /// <summary>Drift control and boost decay, once per render call.</summary>
    private void Control(int n, double nowMs)
    {
        if (_st != PlayoutState.Playing)
        {
            _winMin = double.PositiveInfinity;
            _winSamples = 0;
            _adj = 1;
            return;
        }
        if (nowMs - _cleanSince >= PlayoutTuning.DecayAfterMs)
        {
            _boost = Math.Max(0, _boost - PlayoutTuning.BoostDecayMs);
            _cleanSince = nowMs;
        }
        var level = BufferedMs;
        if (level < _winMin) _winMin = level;
        _winSamples += n;
        if (_winSamples < _outputRate) return;
        // Where the queue's low point should sit: one frame under the target,
        // less the dips jitter causes, never below 10 ms. A deadband of +-10 ms.
        var setpoint = Math.Max(10, TargetMs - PlayoutTuning.FrameMs - 2 * _jitter);
        var low = _winMin;
        if (low > setpoint + 10) _adj = 1 + PlayoutTuning.DriftAdjust;
        else if (low < setpoint - 10) _adj = 1 - PlayoutTuning.DriftAdjust;
        else _adj = 1;
        _winMin = double.PositiveInfinity;
        _winSamples = 0;
    }
}
