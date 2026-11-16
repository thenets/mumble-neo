// Who is talking. Three pieces, one per thread (port of
// macos/Sources/NeoAudio/Talking.swift):
//
//   TalkingTracker (decode thread): the web engine's talkOn/talkOff
//     (web/src/engine/core.ts): a frame lights the speaker in its context,
//     a terminator or 250 ms without frames puts it out, and a straggler
//     that arrives after its spurt's terminator does not light it again.
//   TalkingBoard (decode thread -> UI): an atomic 64-bit bitmap over the
//     mixer slots plus each slot's session and context, so the UI thread
//     samples it every 50 ms without a lock.
//   TalkingStore (UI thread): a port of web/src/state/talking.ts: Set()
//     reports a real edge only (a context change is an edge too), and
//     subscribers hear only their own session.

namespace Neo.Audio;

public static class TalkingTuning
{
    /// <summary>Talking goes out after this long without a frame (core.ts talkTimeoutMs).</summary>
    public const double TimeoutMs = 250;
    /// <summary>Frames this soon after a terminator, and behind it, are stragglers.</summary>
    public const double StragglerMs = 1000;
}

public readonly record struct TalkingEdge(uint Session, bool On, VoiceContext Context);

/// <summary>
/// Decode thread. Allocation-free once its dictionaries have room for the
/// speakers present (they are created with room for MixerTuning.Slots).
/// </summary>
public sealed class TalkingTracker
{
    private readonly Dictionary<uint, (VoiceContext Ctx, double Last)> _talking = new(MixerTuning.Slots);
    private readonly Dictionary<uint, (ushort Seq, double At)> _spurtEnd = new(MixerTuning.Slots);
    private readonly double _timeoutMs;
    private readonly Action<TalkingEdge> _emit;

    public TalkingTracker(Action<TalkingEdge> emit, double timeoutMs = TalkingTuning.TimeoutMs)
    {
        _emit = emit;
        _timeoutMs = timeoutMs;
    }

    /// <summary>A frame from session (already filtered for deafen and local mute).</summary>
    public void Frame(uint session, VoiceContext context, ushort seq, bool terminator, double now)
    {
        var hasEnd = _spurtEnd.TryGetValue(session, out var end);
        if (terminator)
        {
            _spurtEnd[session] = (seq, now);
            Off(session);
        }
        else if (!hasEnd || !Seq.Before(seq, end.Seq) || now - end.At > TalkingTuning.StragglerMs)
        {
            _spurtEnd.Remove(session);
            On(session, context, now);
        }
    }

    /// <summary>Put out speakers silent for longer than the timeout.</summary>
    public void Tick(double now)
    {
        // Removing while enumerating a Dictionary is allowed (.NET Core 3+).
        foreach (var (s, t) in _talking)
        {
            if (now - t.Last >= _timeoutMs) Off(s);
        }
    }

    public void Off(uint session)
    {
        if (!_talking.Remove(session, out var cur)) return;
        _emit(new TalkingEdge(session, false, cur.Ctx));
    }

    /// <summary>Everyone off (deafen, stop).</summary>
    public void Clear()
    {
        foreach (var s in _talking.Keys) Off(s);
    }

    /// <summary>The session left: forget it entirely.</summary>
    public void Remove(uint session)
    {
        Off(session);
        _spurtEnd.Remove(session);
    }

    public bool IsTalking(uint session) => _talking.ContainsKey(session);

    public VoiceContext? Context(uint session) => _talking.TryGetValue(session, out var t) ? t.Ctx : null;

    private void On(uint session, VoiceContext ctx, double now)
    {
        var had = _talking.TryGetValue(session, out var cur);
        _talking[session] = (ctx, now);
        if (!had || cur.Ctx != ctx) _emit(new TalkingEdge(session, true, ctx));
    }
}

/// <summary>
/// Talking state per mixer slot, written by the decode thread and sampled by
/// the UI thread without locks.
/// </summary>
public sealed class TalkingBoard
{
    private long _bits;
    private readonly int[] _sessions;
    private readonly int[] _contexts;

    public TalkingBoard(int slots = MixerTuning.Slots)
    {
        if (slots > 64) throw new ArgumentOutOfRangeException(nameof(slots), "at most 64 slots");
        Slots = slots;
        _sessions = new int[slots];
        _contexts = new int[slots];
    }

    public int Slots { get; }

    /// <summary>Decode thread: slot now holds session, talking (or not) in ctx.</summary>
    public void Set(int slot, uint session, bool talking, VoiceContext context)
    {
        Volatile.Write(ref _sessions[slot], (int)session);
        Volatile.Write(ref _contexts[slot], (int)context);
        var bit = 1L << slot;
        if (talking) Interlocked.Or(ref _bits, bit);
        else Interlocked.And(ref _bits, ~bit);
    }

    public void ClearAll() => Interlocked.Exchange(ref _bits, 0);

    /// <summary>UI thread: everyone talking now, with their context.</summary>
    public Dictionary<uint, VoiceContext> Snapshot()
    {
        var b = (ulong)Interlocked.Read(ref _bits);
        var output = new Dictionary<uint, VoiceContext>();
        while (b != 0)
        {
            var slot = System.Numerics.BitOperations.TrailingZeroCount(b);
            b &= b - 1;
            output[(uint)Volatile.Read(ref _sessions[slot])] = VoiceContexts.FromWire((byte)Volatile.Read(ref _contexts[slot]));
        }
        return output;
    }
}

/// <summary>
/// Port of web/src/state/talking.ts: who is talking, with listeners that fire
/// only on a real edge and only for their own session. Single-threaded (the
/// UI thread).
/// </summary>
public sealed class TalkingStore
{
    private Dictionary<uint, VoiceContext> _on = [];
    private readonly Dictionary<uint, SortedDictionary<int, Action>> _bySession = [];
    private readonly SortedDictionary<int, Action> _any = [];
    private int _nextId;

    /// <summary>A snapshot of everyone talking (a new dictionary after every change).</summary>
    public IReadOnlyDictionary<uint, VoiceContext> All { get; private set; } = new Dictionary<uint, VoiceContext>();

    /// <summary>Returns whether anything changed.</summary>
    public bool Set(uint session, bool talking, VoiceContext context = VoiceContext.Normal)
    {
        var had = _on.TryGetValue(session, out var prev);
        if (talking ? had && prev == context : !had) return false;
        if (talking) _on[session] = context;
        else _on.Remove(session);
        Changed([session]);
        return true;
    }

    /// <summary>Apply a whole snapshot (TalkingBoard.Snapshot()); returns the edges.</summary>
    public List<TalkingEdge> Apply(IReadOnlyDictionary<uint, VoiceContext> snapshot)
    {
        var edges = new List<TalkingEdge>();
        foreach (var (s, ctx) in _on)
        {
            if (!snapshot.ContainsKey(s)) edges.Add(new TalkingEdge(s, false, ctx));
        }
        foreach (var (s, ctx) in snapshot)
        {
            if (!_on.TryGetValue(s, out var cur) || cur != ctx) edges.Add(new TalkingEdge(s, true, ctx));
        }
        if (edges.Count == 0) return edges;
        _on = new Dictionary<uint, VoiceContext>(snapshot);
        Changed(edges.Select(e => e.Session).ToArray());
        return edges;
    }

    public void Clear()
    {
        if (_on.Count == 0) return;
        var sessions = _on.Keys.ToArray();
        _on.Clear();
        Changed(sessions);
    }

    public VoiceContext? Get(uint session) => _on.TryGetValue(session, out var c) ? c : null;

    /// <summary>Returns an unsubscribe action.</summary>
    public Action Subscribe(uint session, Action f)
    {
        var id = _nextId++;
        if (!_bySession.TryGetValue(session, out var map)) _bySession[session] = map = [];
        map[id] = f;
        return () =>
        {
            if (!_bySession.TryGetValue(session, out var m)) return;
            m.Remove(id);
            if (m.Count == 0) _bySession.Remove(session);
        };
    }

    public Action SubscribeAll(Action f)
    {
        var id = _nextId++;
        _any[id] = f;
        return () => _any.Remove(id);
    }

    private void Changed(uint[] sessions)
    {
        All = new Dictionary<uint, VoiceContext>(_on);
        foreach (var s in sessions)
        {
            if (!_bySession.TryGetValue(s, out var map)) continue;
            foreach (var f in map.Values.ToArray()) f();
        }
        foreach (var f in _any.Values.ToArray()) f();
    }
}
