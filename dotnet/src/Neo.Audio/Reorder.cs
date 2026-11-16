// Per-speaker reorder stage, on the decode thread in front of the decoder.
// Frames can arrive late, twice, or out of order. This puts them back in
// sequence order before decoding (Opus decoding is stateful, so order
// matters) and turns gaps into explicit loss marks, which the decoder covers
// with FEC or Opus PLC.
//
// Sequence numbers (docs/protocol.md): u16, 10 ms units, a 20 ms frame adds
// 2, compared with RFC 1982 serial arithmetic.
//
// A faithful port of web/src/audio/reorder.ts by way of
// macos/Sources/NeoAudio/Reorder.swift; ReorderTests carries its test
// vectors. Time is passed in, in milliseconds. Allocation-free: held
// packets are copied into preallocated slots and events go to an
// IReorderSink with the payload as a span (valid during the call only).

namespace Neo.Audio;

public static class ReorderTuning
{
    public const double HoldMs = 20;
    public const int HoldCount = 2;
    public const int MaxJumpFrames = 10;
}

/// <summary>Where the reorder stage's events go, in order.</summary>
public interface IReorderSink
{
    /// <summary>A new talk spurt starts with the next frame (the decoder may reset).</summary>
    void Spurt(ushort seq);

    /// <summary>The next frame in order; the payload is valid during the call only.</summary>
    void Frame(ushort seq, ReadOnlySpan<byte> payload);

    /// <summary>The frame with this sequence number is lost.</summary>
    void Lost(ushort seq);

    /// <summary>The spurt ended (terminator).</summary>
    void End();
}

public record struct ReorderStats(int Received, int Late, int Dup, int Lost, int Spurts);

public static class Seq
{
    /// <summary>RFC 1982 distance from a to b (b - a) as a signed 16-bit value.</summary>
    public static int Diff(ushort a, ushort b) => (short)(ushort)(b - a);

    /// <summary>Serial "a is before b" on u16 sequence numbers.</summary>
    public static bool Before(ushort a, ushort b) => Diff(b, a) < 0;
}

public sealed class Reorder
{
    private const ushort FrameSeq = 2;
    private const int MaxJump = ReorderTuning.MaxJumpFrames * 2;
    /// <summary>Dedup memory, in sequence units (64 frames).</summary>
    private const int History = 128;
    /// <summary>Held packets never exceed a few; more slots only as a margin.</summary>
    private const int Slots = 16;

    private struct Held
    {
        public ushort Seq;
        public bool Terminator;
        public double At;
        public int Slot;
        public int Len;
    }

    private ReorderStats _stats;
    private bool _active;
    private ushort _expected;
    /// <summary>Last terminator's sequence, while waiting for the next spurt.</summary>
    private int _termSeq = -1;
    private readonly Held[] _held = new Held[Slots];
    private int _heldCount;
    private readonly byte[] _payloads;
    private readonly bool[] _slotUsed = new bool[Slots];
    /// <summary>seq -> emitted, for dup detection (ring indexed by seq % History).</summary>
    private readonly int[] _seen = new int[History];
    private readonly IReorderSink _sink;

    public Reorder(IReorderSink sink)
    {
        _sink = sink;
        _payloads = new byte[Slots * OpusVoice.MaxPacket];
        Array.Fill(_seen, -1);
    }

    public ReorderStats Stats => _stats;

    /// <summary>Forget everything (deafen, local mute, reconnect).</summary>
    public void Reset()
    {
        _active = false;
        _termSeq = -1;
        ClearHeld();
        Array.Fill(_seen, -1);
    }

    /// <summary>When Poll next has work to do, or null.</summary>
    public double? Deadline()
    {
        if (_heldCount == 0) return null;
        var at = _held[0].At;
        for (var i = 1; i < _heldCount; i++) at = Math.Min(at, _held[i].At);
        return at + ReorderTuning.HoldMs;
    }

    /// <summary>Release held packets whose hold time is up.</summary>
    public void Poll(double nowMs)
    {
        while (_heldCount > 0)
        {
            var d = Deadline()!.Value;
            if (nowMs < d) return;
            var before = _heldCount;
            ReleaseFirst();
            if (_heldCount >= before) return;
        }
    }

    public void Push(ushort seq, ReadOnlySpan<byte> payload, bool terminator, double nowMs)
    {
        _stats.Received++;
        if (!_active)
        {
            if (_termSeq >= 0)
            {
                var d = Seq.Diff((ushort)_termSeq, seq);
                if (d <= 0 && d >= -MaxJump)
                {
                    // A straggler from the spurt that just ended, or the repeated terminator.
                    if (WasSeen(seq) || d == 0) _stats.Dup++;
                    else _stats.Late++;
                    return;
                }
            }
            StartSpurt(seq);
            Deliver(seq, payload, terminator);
            return;
        }
        var diff = Seq.Diff(_expected, seq);
        if (diff < -MaxJump || diff > MaxJump)
        {
            // The sender restarted its sequence (or we missed a terminator).
            FlushHeld();
            StartSpurt(seq);
            Deliver(seq, payload, terminator);
            return;
        }
        if (diff < 0)
        {
            if (WasSeen(seq)) _stats.Dup++;
            else _stats.Late++;
            return;
        }
        if (diff == 0)
        {
            Deliver(seq, payload, terminator);
            Drain();
            return;
        }
        // Ahead of expected: hold it (dropping a duplicate of a held packet).
        for (var j = 0; j < _heldCount; j++)
        {
            if (_held[j].Seq == seq)
            {
                _stats.Dup++;
                return;
            }
        }
        var i = _heldCount;
        while (i > 0 && Seq.Diff(_held[i - 1].Seq, seq) < 0) i--;
        Insert(i, seq, payload, terminator, nowMs);
        if (_heldCount >= ReorderTuning.HoldCount) ReleaseFirst();
        Poll(nowMs);
    }

    private void StartSpurt(ushort seq)
    {
        _active = true;
        _termSeq = -1;
        _expected = seq;
        ClearHeld();
        _stats.Spurts++;
        _sink.Spurt(seq);
    }

    private bool WasSeen(ushort seq) => _seen[seq % History] == seq;

    /// <summary>Emit a packet that is exactly the expected one.</summary>
    private void Deliver(ushort seq, ReadOnlySpan<byte> payload, bool terminator)
    {
        _seen[seq % History] = seq;
        if (!payload.IsEmpty) _sink.Frame(seq, payload);
        if (terminator)
        {
            _sink.End();
            _active = false;
            _termSeq = seq;
            // Anything still held belongs after the terminator: it is a new
            // spurt that overtook it, so keep it for the next push to start from.
            var n = _heldCount;
            if (n == 0) return;
            Span<Held> rest = stackalloc Held[n];
            _held.AsSpan(0, n).CopyTo(rest);
            _heldCount = 0; // the slots stay reserved until each is re-pushed
            foreach (var h in rest)
            {
                Push(h.Seq, SlotSpan(h), h.Terminator, h.At);
                _slotUsed[h.Slot] = false;
            }
            return;
        }
        _expected = (ushort)(seq + FrameSeq);
    }

    /// <summary>Emit held packets that are now in order.</summary>
    private void Drain()
    {
        while (_active && _heldCount > 0 && _held[0].Seq == _expected)
        {
            var first = _held[0];
            RemoveAt(0);
            Deliver(first.Seq, SlotSpan(first), first.Terminator);
            _slotUsed[first.Slot] = false;
        }
    }

    /// <summary>Declare the gap before the oldest held packet lost and play on.</summary>
    private void ReleaseFirst()
    {
        if (_heldCount == 0 || !_active) return;
        var firstSeq = _held[0].Seq;
        while (Seq.Diff(_expected, firstSeq) >= FrameSeq)
        {
            _sink.Lost(_expected);
            _stats.Lost++;
            _expected = (ushort)(_expected + FrameSeq);
        }
        // An odd gap (a sender with 10 ms frames) realigns on the held packet.
        _expected = firstSeq;
        Drain();
    }

    private void FlushHeld()
    {
        while (_active && _heldCount > 0) ReleaseFirst();
        ClearHeld();
    }

    private ReadOnlySpan<byte> SlotSpan(in Held h) => _payloads.AsSpan(h.Slot * OpusVoice.MaxPacket, h.Len);

    private void Insert(int i, ushort seq, ReadOnlySpan<byte> payload, bool terminator, double at)
    {
        if (_heldCount == Slots)
        {
            // Cannot happen with HoldCount 2; play safe by releasing the oldest first.
            ReleaseFirst();
            if (_heldCount == Slots) return;
            i = Math.Min(i, _heldCount);
        }
        var slot = Array.IndexOf(_slotUsed, false);
        if (slot < 0) return;
        _slotUsed[slot] = true;
        var len = Math.Min(payload.Length, OpusVoice.MaxPacket);
        payload[..len].CopyTo(_payloads.AsSpan(slot * OpusVoice.MaxPacket));
        Array.Copy(_held, i, _held, i + 1, _heldCount - i);
        _held[i] = new Held { Seq = seq, Terminator = terminator, At = at, Slot = slot, Len = len };
        _heldCount++;
    }

    private void RemoveAt(int i)
    {
        Array.Copy(_held, i + 1, _held, i, _heldCount - i - 1);
        _heldCount--;
    }

    private void ClearHeld()
    {
        for (var i = 0; i < _heldCount; i++) _slotUsed[_held[i].Slot] = false;
        _heldCount = 0;
    }
}
