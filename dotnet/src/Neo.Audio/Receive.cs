// The decode thread's work: received frames from the inbox, per speaker
// Reorder -> Opus decode / FEC / PLC -> PlayoutBuffer -> the speaker's mixer
// slot ring, plus talking edges and the per-slot gains. Port of
// macos/Sources/NeoAudio/Receive.swift.
//
// Loss handling: Reorder emits a lost mark only when a later packet is
// already held, and drains that packet right after; so a run of lost marks is
// followed by the packet that ended it. The last lost frame of the run is
// recovered from that packet's in-band FEC, earlier ones by Opus PLC
// (opus_decode(NULL)); a run ended by a bare terminator gets PLC only.
//
// The playout buffer still conceals render-time underruns (PLC.cs), as on
// the web. Not thread-safe: owned by the decode thread (tests drive it
// directly with their own clock). Allocation-free per frame once a speaker
// has its slot (a new speaker allocates its decoder and buffers).

namespace Neo.Audio;

/// <summary>Per-session listening settings, set from the UI thread. Treat as immutable; use <c>with</c>.</summary>
public sealed record ListenSettings
{
    private static readonly Dictionary<uint, float> NoVolumes = [];
    private static readonly HashSet<uint> NoSessions = [];

    /// <summary>Local volume per session (linear, 1 = unchanged).</summary>
    public IReadOnlyDictionary<uint, float> Volume { get; init; } = NoVolumes;
    /// <summary>Locally muted sessions.</summary>
    public IReadOnlySet<uint> Muted { get; init; } = NoSessions;
    /// <summary>Sessions that are priority speakers.</summary>
    public IReadOnlySet<uint> Priority { get; init; } = NoSessions;
    /// <summary>Jitter buffer bounds, ms.</summary>
    public double PlayoutMinMs { get; init; } = PlayoutTuning.DefaultMinMs;
    public double PlayoutMaxMs { get; init; } = PlayoutTuning.DefaultMaxMs;
    public bool Deafened { get; init; }
}

public record struct SpeakerStats(uint Session, int Slot)
{
    public int FramesDecoded { get; set; }
    public int FecRecovered { get; set; }
    public int PlcFrames { get; set; }
    public int DecodeErrors { get; set; }
    public ReorderStats Reorder { get; set; }
    public PlayoutStats Playout { get; set; } = new();
}

internal sealed class Speaker : IReorderSink
{
    public readonly uint Session;
    public readonly int Slot;
    public readonly Reorder Reorder;
    public readonly OpusVoiceDecoder Decoder;
    public readonly PlayoutBuffer Playout;
    public double LastActive;
    /// <summary>Lost marks waiting for the packet that ends the run (its FEC).</summary>
    private readonly List<ushort> _pendingLost = new(32);
    public SpeakerStats Stats;
    private readonly ReceivePipeline _owner;

    public Speaker(uint session, int slot, double outputRate, ListenSettings settings, double now, ReceivePipeline owner)
    {
        Session = session;
        Slot = slot;
        _owner = owner;
        Decoder = new OpusVoiceDecoder();
        Playout = new PlayoutBuffer(outputRate, settings.PlayoutMinMs, settings.PlayoutMaxMs);
        LastActive = now;
        Stats = new SpeakerStats(session, slot);
        Reorder = new Reorder(this);
    }

    public void Spurt(ushort seq) => ConcealPending(_owner.Now);

    public void Lost(ushort seq) => _pendingLost.Add(seq);

    public void Frame(ushort seq, ReadOnlySpan<byte> payload)
    {
        var now = _owner.Now;
        var pcm = _owner.Pcm;
        if (_pendingLost.Count > 0)
        {
            var last = _pendingLost[^1];
            _pendingLost.RemoveAt(_pendingLost.Count - 1);
            ConcealPending(now);
            var ok = TryDecode(payload, pcm, fec: true);
            if (ok == OpusVoice.FrameSamples)
            {
                Stats.FecRecovered++;
                Playout.PushPcm(last, pcm.AsSpan(0, ok), now);
            }
            else
            {
                Playout.PushLost(last, now);
            }
        }
        // A packet that is not one 20 ms frame (the only size the protocol carries) plays as lost.
        var n = OpusVoiceDecoder.Samples(payload) == OpusVoice.FrameSamples ? TryDecode(payload, pcm, fec: false) : -1;
        if (n == OpusVoice.FrameSamples)
        {
            Stats.FramesDecoded++;
            Playout.PushPcm(seq, pcm.AsSpan(0, n), now);
        }
        else
        {
            Stats.DecodeErrors++;
            ConcealOne(seq, now);
        }
    }

    public void End()
    {
        ConcealPending(_owner.Now);
        Playout.End();
    }

    private int TryDecode(ReadOnlySpan<byte> payload, float[] pcm, bool fec)
    {
        try
        {
            return fec ? Decoder.DecodeFec(payload, pcm) : Decoder.Decode(payload, pcm);
        }
        catch (OpusException)
        {
            return -1;
        }
    }

    /// <summary>PLC for every pending lost mark.</summary>
    private void ConcealPending(double now)
    {
        foreach (var seq in _pendingLost) ConcealOne(seq, now);
        _pendingLost.Clear();
    }

    private void ConcealOne(ushort seq, double now)
    {
        var pcm = _owner.Pcm;
        int n;
        try
        {
            n = Decoder.Conceal(pcm);
        }
        catch (OpusException)
        {
            n = -1;
        }
        if (n == OpusVoice.FrameSamples)
        {
            Stats.PlcFrames++;
            Playout.PushPcm(seq, pcm.AsSpan(0, n), now);
        }
        else
        {
            Playout.PushLost(seq, now);
        }
    }

    public void Reset()
    {
        Reorder.Reset();
        Decoder.Reset();
        _pendingLost.Clear();
        Playout.Reset();
    }

    public void Dispose() => Decoder.Dispose();
}

public sealed class ReceivePipeline
{
    public const double IdleMs = 30_000;
    /// <summary>Render granularity when filling slot rings.</summary>
    internal const int Chunk = 128;
    private const int EdgeLimit = 1024;

    private readonly Dictionary<uint, Speaker> _speakers;
    private readonly Stack<int> _freeSlots;
    private ListenSettings _settings = new();
    private readonly TalkingTracker _tracker;
    private double _outputRate;
    private readonly float[] _renderBuf = new float[Chunk];
    private readonly List<uint> _idle;
    private bool _priorityTalking;
    private bool _gainsDirty = true;
    private readonly List<TalkingEdge> _edges = new(EdgeLimit + 1);
    private int _dropped;

    public ReceivePipeline(MixerStorage mixer, TalkingBoard board, double outputRate = 48_000)
    {
        Mixer = mixer;
        Board = board;
        _outputRate = outputRate;
        _speakers = new Dictionary<uint, Speaker>(mixer.SlotCount);
        _freeSlots = new Stack<int>(mixer.SlotCount);
        for (var i = mixer.SlotCount - 1; i >= 0; i--) _freeSlots.Push(i);
        _idle = new List<uint>(mixer.SlotCount);
        _tracker = new TalkingTracker(OnEdge);
    }

    public MixerStorage Mixer { get; }
    public TalkingBoard Board { get; }

    internal double Now { get; private set; }

    /// <summary>Decode output scratch (one frame).</summary>
    internal float[] Pcm { get; } = new float[OpusVoice.FrameSamples];

    public void SetOutputRate(double rate)
    {
        _outputRate = rate;
        foreach (var s in _speakers.Values) s.Playout.SetOutputRate(rate);
    }

    public void Apply(ListenSettings next)
    {
        var old = _settings;
        _settings = next;
        if (next.PlayoutMinMs != old.PlayoutMinMs || next.PlayoutMaxMs != old.PlayoutMaxMs)
        {
            foreach (var s in _speakers.Values) s.Playout.Configure(next.PlayoutMinMs, next.PlayoutMaxMs);
        }
        if (next.Deafened && !old.Deafened) SilenceAll();
        // A locally muted speaker's buffered spurt is no longer wanted.
        foreach (var session in next.Muted)
        {
            if (old.Muted.Contains(session)) continue;
            if (_speakers.TryGetValue(session, out var s))
            {
                s.Reset();
                _tracker.Off(session);
            }
        }
        _gainsDirty = true;
    }

    /// <summary>One received frame (from the inbox).</summary>
    public void Receive(in ReceivedVoice v, ReadOnlySpan<byte> opus, double now)
    {
        Now = now;
        if (_settings.Deafened || _settings.Muted.Contains(v.Sender)) return;
        var s = GetSpeaker(v.Sender, now);
        if (s is null)
        {
            _dropped++;
            return;
        }
        s.LastActive = now;
        var term = v.IsTerminator;
        _tracker.Frame(v.Sender, v.Context, v.Seq, term, now);
        s.Reorder.Push(v.Seq, opus, term, now);
    }

    /// <summary>Everything waiting in the inbox.</summary>
    public void ReceiveAll(VoiceInbox inbox, double now)
    {
        Span<byte> buf = stackalloc byte[OpusVoice.MaxPacket];
        while (inbox.TryTake(out var v, buf, out var n)) Receive(v, buf[..n], now);
    }

    /// <summary>Timers: reorder holds, talking timeouts, idle speakers; then gains.</summary>
    public void Tick(double now)
    {
        Now = now;
        foreach (var s in _speakers.Values) s.Reorder.Poll(now);
        _tracker.Tick(now);
        _idle.Clear();
        foreach (var (id, s) in _speakers)
        {
            if (now - s.LastActive > IdleMs && s.Playout.IsSilent) _idle.Add(id);
        }
        foreach (var id in _idle) Remove(id, _speakers[id]);
        if (_gainsDirty) UpdateGains();
    }

    /// <summary>Keep each active slot's ring <paramref name="ahead"/> samples ahead of the mixer.</summary>
    public void Fill(int ahead, double now)
    {
        Now = now;
        foreach (var s in _speakers.Values)
        {
            var ring = Mixer.Core.Ring(s.Slot);
            while (ring.AvailableToRead() < ahead && !s.Playout.IsSilent)
            {
                var n = Math.Min(Chunk, ring.AvailableToWrite());
                if (n <= 0) break;
                var buf = _renderBuf.AsSpan(0, n);
                s.Playout.Render(buf, now);
                ring.Write(buf);
            }
        }
    }

    /// <summary>The session left the server.</summary>
    public void RemoveSession(uint session)
    {
        _tracker.Remove(session);
        if (_speakers.TryGetValue(session, out var s)) Remove(session, s);
    }

    public List<SpeakerStats> Stats()
    {
        var list = new List<SpeakerStats>(_speakers.Count);
        foreach (var s in _speakers.Values)
        {
            var st = s.Stats;
            st.Reorder = s.Reorder.Stats;
            st.Playout = s.Playout.Stats();
            list.Add(st);
        }
        list.Sort((a, b) => a.Session.CompareTo(b.Session));
        return list;
    }

    /// <summary>Edges since the last call (tests, stats).</summary>
    public List<TalkingEdge> TakeEdges()
    {
        var e = new List<TalkingEdge>(_edges);
        _edges.Clear();
        return e;
    }

    public int DroppedNoSlot => _dropped;

    private Speaker? GetSpeaker(uint session, double now)
    {
        if (_speakers.TryGetValue(session, out var found)) return found;
        if (!_freeSlots.TryPop(out var slot)) return null;
        Speaker s;
        try
        {
            s = new Speaker(session, slot, _outputRate, _settings, now, this);
        }
        catch (OpusException)
        {
            _freeSlots.Push(slot);
            return null;
        }
        _speakers[session] = s;
        Board.Set(slot, session, false, VoiceContext.Normal);
        Mixer.Activate(slot, GainFor(session));
        return s;
    }

    private void Remove(uint session, Speaker s)
    {
        _tracker.Off(session);
        Mixer.Deactivate(s.Slot);
        Board.Set(s.Slot, 0, false, VoiceContext.Normal);
        _speakers.Remove(session);
        _freeSlots.Push(s.Slot);
        s.Dispose();
    }

    private void SilenceAll()
    {
        foreach (var s in _speakers.Values) s.Reset();
        _tracker.Clear();
    }

    private void OnEdge(TalkingEdge e)
    {
        _edges.Add(e);
        if (_edges.Count > EdgeLimit) _edges.RemoveRange(0, _edges.Count - EdgeLimit);
        if (_speakers.TryGetValue(e.Session, out var s)) Board.Set(s.Slot, e.Session, e.On, e.Context);
        if (_settings.Priority.Contains(e.Session)) _gainsDirty = true;
    }

    private float GainFor(uint session) =>
        MixerTuning.SpeakerGain(_settings.Volume.TryGetValue(session, out var v) ? v : 1, _settings.Muted.Contains(session),
            _priorityTalking, _settings.Priority.Contains(session));

    private void UpdateGains()
    {
        _gainsDirty = false;
        // Only a session with a speaker can be talking; iterating the speakers
        // (a struct enumerator) instead of the settings' set does not allocate.
        _priorityTalking = false;
        foreach (var id in _speakers.Keys)
        {
            if (_settings.Priority.Contains(id) && _tracker.IsTalking(id))
            {
                _priorityTalking = true;
                break;
            }
        }
        foreach (var (id, s) in _speakers) Mixer.SetGain(s.Slot, GainFor(id));
    }
}
