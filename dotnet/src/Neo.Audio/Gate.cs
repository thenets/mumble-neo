// The transmit gate: decides, per 20 ms capture frame, whether the frame is
// sent. Voice activity (hysteresis + release), push-to-talk, mute, and a
// pre-roll of frames from just before the gate opened so the first syllable
// is not clipped. Closing the gate makes the encoder send a terminator
// (twice).
//
// A faithful port of web/src/audio/gate.ts by way of
// macos/Sources/NeoAudio/Gate.swift; GateTests carries its test vectors.
// Runs on the TX thread (not real-time). Allocation-free per frame: the
// pre-roll lives in preallocated frame buffers.

namespace Neo.Audio;

public static class GateLevels
{
    /// <summary>Below this the reading is room tone and not worth acting on at all.</summary>
    public const double FloorDb = -70;
    /// <summary>The gate closes only this far below the open threshold (hysteresis).</summary>
    public const double CloseMarginDb = 4;
    /// <summary>At or above this a frame counts as clipping.</summary>
    public const double ClipDb = -3;
    /// <summary>The level meter's scale: LevelMinDb at the left edge, LevelMaxDb at the right.</summary>
    public const double LevelMinDb = -60;
    public const double LevelMaxDb = -6;
    /// <summary>Duration of one gate frame.</summary>
    public const double FrameMs = 20;

    /// <summary>RMS (linear, 0..1) to dBFS, floored at FloorDb.</summary>
    public static double DbFromRms(double rms) => rms <= 0 ? FloorDb : Math.Max(FloorDb, 20 * Math.Log10(rms));

    /// <summary>RMS of a frame, in dBFS.</summary>
    public static double FrameDb(ReadOnlySpan<float> pcm)
    {
        var sum = 0.0;
        foreach (var v in pcm) sum += (double)v * v;
        return DbFromRms(pcm.IsEmpty ? 0 : Math.Sqrt(sum / pcm.Length));
    }

    /// <summary>dBFS to a 0..1 position on the meter (not clamped).</summary>
    public static double DbToFraction(double db) => (db - LevelMinDb) / (LevelMaxDb - LevelMinDb);

    /// <summary>A 0..1 meter position to dBFS.</summary>
    public static double FractionToDb(double fraction) => LevelMinDb + fraction * (LevelMaxDb - LevelMinDb);
}

public enum GateMode
{
    Vad,
    Ptt,
    PttMute,
}

public static class GateModes
{
    /// <summary>The settings-file spelling ("vad", "ptt", "ptt-mute").</summary>
    public static string Wire(this GateMode m) => m switch
    {
        GateMode.Ptt => "ptt",
        GateMode.PttMute => "ptt-mute",
        _ => "vad",
    };

    public static GateMode? Parse(string? s) => s switch
    {
        "vad" => GateMode.Vad,
        "ptt" => GateMode.Ptt,
        "ptt-mute" => GateMode.PttMute,
        _ => null,
    };
}

public record struct GateOptions(
    GateMode Mode = GateMode.Vad,
    double ThresholdDb = -40,
    double ReleaseMs = 300,
    // Frames kept from before opening (default 2 = 40 ms).
    int PreRollFrames = 2,
    // VAD only opens on frames that also sound like speech (automatic audio).
    bool RequireVoiced = false)
{
    public GateOptions() : this(GateMode.Vad) { }
}

/// <summary>
/// The gate's verdict for one frame. The frames to encode now (pre-roll on
/// opening, else the frame itself), oldest first, are
/// <c>gate.Sent(0) .. gate.Sent(SendCount - 1)</c>, valid until the next push.
/// </summary>
public readonly record struct GateDecision(int SendCount, bool Closed, bool Open);

/// <summary>
/// Per-frame transmit gate (see web/src/audio/gate.ts for the rules).
///
/// Hysteresis: closing needs the level CloseMarginDb below the threshold.
/// Release: the gate stays open ReleaseMs after the level drops. Frames in
/// the hysteresis band neither open the gate nor restart the release clock
/// once it is running; a frame at or above the threshold stops it.
/// With RequireVoiced, an unvoiced frame counts as silence however loud.
/// Modes: vad; ptt (with pre-roll); ptt-mute (no pre-roll). Mute overrides
/// everything and clears the pre-roll.
/// </summary>
public sealed class Gate
{
    private GateOptions _options;
    private bool _pttDown;
    private bool _muted;
    private bool _open;
    /// <summary>ms the level has been below the close level, or -1 when not counting.</summary>
    private double _belowMs = -1;

    private readonly int _frameCapacity;
    // Frame buffers: the pre-roll ring and the current frame. A slot holds
    // one frame; _len its length.
    private float[][] _slots = [];
    private int[] _len = [];
    // Pre-roll: slot indices, oldest first, as a ring.
    private int[] _ring = [];
    private int _head;
    private int _count;
    // Slots handed out by the last push (Sent(i)).
    private int[] _sent = [];
    private int _sentCount;

    public Gate(GateOptions options, int frameCapacity = AudioFormat.FrameSamples)
    {
        _options = options;
        _frameCapacity = frameCapacity;
        EnsureSlots();
    }

    public GateOptions CurrentOptions => _options;

    /// <summary>Retune without losing state.</summary>
    public void Configure(GateOptions options)
    {
        _options = options;
        EnsureSlots();
        var limit = PreRollLimit();
        while (_count > limit) DropOldest();
    }

    /// <summary>Retune without losing state.</summary>
    public void Configure(Func<GateOptions, GateOptions> change) => Configure(change(_options));

    /// <summary>Push-to-talk key state and mute; both override VAD.</summary>
    public void SetManual(bool? pttDown = null, bool? muted = null)
    {
        if (pttDown is { } p) _pttDown = p;
        if (muted is { } m)
        {
            _muted = m;
            if (m) ClearPreRoll();
        }
    }

    public bool Open => _open;

    /// <summary>Close and forget the pre-roll (e.g. capture restarted); returns whether it was open.</summary>
    public bool Reset()
    {
        var was = _open;
        _open = false;
        _belowMs = -1;
        ClearPreRoll();
        return was;
    }

    /// <summary>The i-th frame to send from the last push (valid until the next push).</summary>
    public ReadOnlySpan<float> Sent(int i)
    {
        if ((uint)i >= (uint)_sentCount) throw new ArgumentOutOfRangeException(nameof(i));
        var s = _sent[i];
        return _slots[s].AsSpan(0, _len[s]);
    }

    /// <summary>Feed one 20 ms frame, its level and whether it sounds like speech.</summary>
    public GateDecision Push(ReadOnlySpan<float> pcm, double db, bool voiced = true)
    {
        if (pcm.Length > _frameCapacity) throw new ArgumentException("frame larger than the gate's capacity", nameof(pcm));
        _sentCount = 0;
        if (WantOpen(db, voiced))
        {
            if (_open)
            {
                var cur = FreeSlot();
                Store(cur, pcm);
                _sent[_sentCount++] = cur;
                return new GateDecision(1, false, true);
            }
            _open = true;
            for (var i = 0; i < _count; i++) _sent[_sentCount++] = _ring[(_head + i) % _ring.Length];
            var slot = FreeSlot();
            Store(slot, pcm);
            _sent[_sentCount++] = slot;
            // The pre-roll's slots are handed out; the ring forgets them.
            _head = 0;
            _count = 0;
            return new GateDecision(_sentCount, false, true);
        }
        var closed = _open;
        _open = false;
        _belowMs = -1;
        if (!_muted)
        {
            var limit = PreRollLimit();
            if (limit > 0)
            {
                if (_count >= limit) DropOldest();
                var slot = FreeSlot();
                Store(slot, pcm);
                _ring[(_head + _count) % _ring.Length] = slot;
                _count++;
            }
        }
        return new GateDecision(0, closed, false);
    }

    private int PreRollLimit() => _options.Mode == GateMode.PttMute ? 0 : Math.Max(0, _options.PreRollFrames);

    private void Store(int slot, ReadOnlySpan<float> pcm)
    {
        pcm.CopyTo(_slots[slot]);
        _len[slot] = pcm.Length;
    }

    /// <summary>A slot that is neither in the pre-roll nor handed out by this push.</summary>
    private int FreeSlot()
    {
        for (var s = 0; s < _slots.Length; s++)
        {
            if (InPreRoll(s) || InSent(s)) continue;
            return s;
        }
        throw new InvalidOperationException("gate: no free frame slot");
    }

    private bool InPreRoll(int s)
    {
        for (var i = 0; i < _count; i++)
        {
            if (_ring[(_head + i) % _ring.Length] == s) return true;
        }
        return false;
    }

    private bool InSent(int s)
    {
        for (var i = 0; i < _sentCount; i++)
        {
            if (_sent[i] == s) return true;
        }
        return false;
    }

    private void DropOldest()
    {
        _head = (_head + 1) % _ring.Length;
        _count--;
    }

    private void ClearPreRoll()
    {
        _head = 0;
        _count = 0;
    }

    /// <summary>Room for the pre-roll limit plus the frame being pushed (grows only on Configure).</summary>
    private void EnsureSlots()
    {
        var need = Math.Max(0, _options.PreRollFrames) + 1;
        if (_slots.Length >= need) return;
        var slots = new float[need][];
        var len = new int[need];
        for (var i = 0; i < need; i++)
        {
            slots[i] = i < _slots.Length ? _slots[i] : new float[_frameCapacity];
            len[i] = i < _len.Length ? _len[i] : 0;
        }
        var ring = new int[need];
        for (var i = 0; i < _count; i++) ring[i] = _ring[(_head + i) % _ring.Length];
        _slots = slots;
        _len = len;
        _ring = ring;
        _head = 0;
        _sent = new int[need];
        _sentCount = 0;
    }

    private bool WantOpen(double dbIn, bool voiced)
    {
        if (_muted) return false;
        if (_options.Mode != GateMode.Vad) return _pttDown;
        var db = dbIn;
        // Not speech: as good as silence, so typing cannot hold the gate in its hysteresis band either.
        if (_options.RequireVoiced && !voiced) db = double.NegativeInfinity;
        var threshold = _options.ThresholdDb;
        if (db >= threshold)
        {
            _belowMs = -1;
            return true;
        }
        if (!_open) return false;
        if (_belowMs < 0)
        {
            if (db >= threshold - GateLevels.CloseMarginDb) return true; // hysteresis band
            _belowMs = 0;
        }
        _belowMs += GateLevels.FrameMs;
        if (_belowMs <= _options.ReleaseMs) return true;
        if (db < threshold - GateLevels.CloseMarginDb) return false;
        // Release ran out inside the band: keep going and wait for a clear drop.
        _belowMs = -1;
        return true;
    }
}
