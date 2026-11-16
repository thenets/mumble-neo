// Port of macos/Tests/NeoAudioTests/PipelineTests.swift: the TX and decode
// pipelines end to end, without devices or threads.
namespace Neo.Audio.Tests;

/// <summary>A port that records what was sent and answers a scripted result.</summary>
internal sealed class RecordingPort : IVoicePort
{
    public readonly record struct Sent(byte Target, ushort Seq, VoiceFlags Flags, int Bytes);

    private readonly object _lock = new();
    private readonly List<Sent> _sent = [];
    public VoiceSendResult Answer = VoiceSendResult.Sent;
    public IVoiceReceiver? Receiver;

    public VoiceSendResult SendVoice(in OutboundVoiceFrame f)
    {
        lock (_lock) _sent.Add(new Sent(f.Target, f.Seq, f.Flags, f.Opus.Length));
        return Answer;
    }

    public void SetVoiceReceiver(IVoiceReceiver? r) => Receiver = r;

    public List<Sent> SentFrames
    {
        get
        {
            lock (_lock) return [.. _sent];
        }
    }
}

/// <summary>A received frame for the tests to deliver.</summary>
internal sealed record TestVoice(ReceivedVoice Header, byte[] Opus);

internal static class PipelineHelpers
{
    public static TransmitPipeline Tx(RecordingPort port, Func<TransmitSettings, TransmitSettings>? change = null)
    {
        var p = new TransmitPipeline(new TransmitLevels(), () => port, 1001);
        var s = new TransmitSettings { Auto = false, ThresholdDb = -40, ReleaseMs = 0, PreRollFrames = 2 };
        p.Apply(change is null ? s : change(s));
        return p;
    }

    /// <summary>Encode a signal into voice packets with seq from seq0.</summary>
    public static List<(ushort Seq, byte[] Opus)> Packets(float[] x, int frames, ushort seq0 = 100)
    {
        using var enc = new OpusVoiceEncoder();
        return Enumerable.Range(0, frames).Select(k => ((ushort)(seq0 + 2 * k), enc.Encode(Signals.Frame(x, k)))).ToList();
    }

    public static TestVoice Voice(uint sender, ushort seq, byte[] opus, VoiceContext ctx = VoiceContext.Normal, bool term = false) =>
        new(new ReceivedVoice(sender, ctx, term ? VoiceFlags.Terminator : VoiceFlags.None, seq, null, 0, false), opus);
}

/// <summary>Drive the receive pipeline and the mixer in 20 ms steps; collects the mix.</summary>
internal sealed class RxHarness
{
    public readonly MixerStorage Mixer = new(8);
    public readonly TalkingBoard Board = new(8);
    public readonly ReceivePipeline Rx;
    public double Now;
    public readonly List<float> Out = [];
    private readonly float[] _buf = new float[480];

    public RxHarness() => Rx = new ReceivePipeline(Mixer, Board);

    /// <summary>One 20 ms step: deliver frames, run timers, fill, render 960 samples.</summary>
    public void Step(params TestVoice[] frames)
    {
        foreach (var f in frames) Rx.Receive(f.Header, f.Opus, Now);
        Rx.Tick(Now);
        // Fill in 10 ms halves, rendering in between, as the threads would.
        for (var h = 0; h < 2; h++)
        {
            Rx.Fill(480 + 128, Now);
            Mixer.Core.Render(_buf);
            Out.AddRange(_buf);
            Now += 10;
        }
    }

    public float[] Slice(int from, int to) => Out.Skip(from).Take(to - from).ToArray();
}

public class TransmitTests
{
    private static readonly SineSource Loud = new(300, 0.3f);

    [Fact]
    public void FramesSeqAndTheDoubleTerminator()
    {
        var port = new RecordingPort();
        var p = PipelineHelpers.Tx(port);
        var src = Loud;
        var quiet = new float[960];
        p.FeedFrame(quiet); // pre-roll
        p.FeedFrame(quiet);
        for (var i = 0; i < 5; i++) p.FeedFrame(src.Next(960));
        p.FeedFrame(quiet); // release 0: closes
        p.FeedFrame(quiet); // the second terminator rides on the next tick
        var s = port.SentFrames;
        // Two pre-roll frames + 5 voiced, from the even start 1000, +2 each.
        var audio = s.Where(x => (x.Flags & VoiceFlags.Terminator) == 0).ToList();
        Assert.Equal(Enumerable.Range(0, 7).Select(i => (ushort)(1000 + 2 * i)), audio.Select(a => a.Seq));
        Assert.All(audio, a => Assert.True(a.Bytes == 100 && a.Target == 0));
        var term = s.Where(x => (x.Flags & VoiceFlags.Terminator) != 0).ToList();
        Assert.Equal(2, term.Count);
        Assert.All(term, t => Assert.True(t.Seq == 1014 && t.Bytes == 0));
        Assert.Equal(9, p.Levels.FramesSent);
    }

    [Fact]
    public void ResamplesTheInputRateIntoWholeFrames()
    {
        var port = new RecordingPort();
        var p = PipelineHelpers.Tx(port, s => s with { Mode = GateMode.Ptt, PttDown = true });
        p.SetInputRate(44_100);
        var src = new SineSource(300, 0.3f, 44_100);
        // One second at 44.1 kHz in odd chunks: 50 frames (one sample short at most).
        for (var i = 0; i < 100; i++) p.Feed(src.Next(441));
        Assert.True(Math.Abs(port.SentFrames.Count - 50) <= 1);
    }

    [Fact]
    public void WaitDropsTheFrameButSeqMovesOn()
    {
        var port = new RecordingPort();
        var p = PipelineHelpers.Tx(port, s => s with { Mode = GateMode.Ptt, PttDown = true, PreRollFrames = 0 });
        var src = Loud;
        port.Answer = VoiceSendResult.Wait;
        p.FeedFrame(src.Next(960));
        port.Answer = VoiceSendResult.Sent;
        p.FeedFrame(src.Next(960));
        Assert.Equal([(ushort)1000, (ushort)1002], port.SentFrames.Select(x => x.Seq));
        Assert.Equal(1, p.Stats.Waits);
        Assert.Equal(1, p.Levels.FramesDropped);
        Assert.True(p.Levels.Sending);
    }

    [Fact]
    public void MuteClosesTheGateWithATerminatorAndTargetsFollowTheSpurt()
    {
        var port = new RecordingPort();
        var p = PipelineHelpers.Tx(port, s => s with { Mode = GateMode.Vad, Target = 3, PreRollFrames = 0 });
        var src = Loud;
        p.FeedFrame(src.Next(960));
        // The whisper key went up as mute came on.
        p.Apply(p.CurrentSettings with { Muted = true, Target = 0 });
        p.FeedFrame(src.Next(960));
        var sent = port.SentFrames;
        Assert.Equal(3, sent[0].Target);
        Assert.True((sent[^1].Flags & VoiceFlags.Terminator) != 0);
        Assert.Equal(3, sent[^1].Target); // the terminator goes where the spurt went
        Assert.False(p.Levels.GateOpen);
    }

    [Fact]
    public void AHeldVoiceTargetTransmitsLikePushToTalk()
    {
        var port = new RecordingPort();
        var p = PipelineHelpers.Tx(port, s => s with { Mode = GateMode.Vad, ThresholdDb = 0 }); // VAD would never open
        p.Apply(p.CurrentSettings with { Target = 2, PttDown = true });
        p.FeedFrame(new float[960]);
        Assert.Equal(2, port.SentFrames[0].Target);
    }

    [Fact]
    public void AutomaticAudioDrivesTheGate()
    {
        var port = new RecordingPort();
        var p = PipelineHelpers.Tx(port, s => s with { Auto = true });
        var room = new SineSource(100, 0.0003f);
        for (var i = 0; i < 100; i++) p.FeedFrame(room.Next(960));
        Assert.Empty(port.SentFrames);
        // Speech-like: harmonic, syllable-rate envelope (passes the energy detector's crest and variance checks).
        var v = Signals.VoiceLike(100);
        for (var k = 0; k < 100; k++) p.FeedFrame(Signals.Frame(v, k));
        Assert.NotEmpty(port.SentFrames);
        Assert.True(p.Levels.ThresholdDb.Load() < -20);
    }
}

public class ReceiveTests
{
    [Fact]
    public void DecodesAndPlaysAToneThroughTheMixer()
    {
        var src = new SineSource(440, 0.3f);
        var x = src.Next(960 * 100);
        var pk = PipelineHelpers.Packets(x, 100);
        var h = new RxHarness();
        foreach (var (seq, p) in pk) h.Step(PipelineHelpers.Voice(7, seq, p));
        for (var i = 0; i < 10; i++) h.Step();
        var tail = h.Slice(30 * 960, 90 * 960);
        Assert.True(Goertzel.Purity(tail, 440, 48_000) > 0.9);
        Assert.True(Signals.Rms(tail, 0, tail.Length) > 0.15);
        var st = h.Rx.Stats()[0];
        Assert.Equal(100, st.FramesDecoded);
        Assert.Equal(0, st.Playout.Underruns);
    }

    [Fact]
    public void ALostFrameIsRecoveredByFec()
    {
        var x = Signals.VoiceLike(60);
        var pk = PipelineHelpers.Packets(x, 60);
        var h = new RxHarness();
        for (var i = 0; i < pk.Count; i++)
        {
            if (i != 30) h.Step(PipelineHelpers.Voice(7, pk[i].Seq, pk[i].Opus));
        }
        var st = h.Rx.Stats()[0];
        Assert.Equal(1, st.FecRecovered);
        Assert.Equal(0, st.PlcFrames);
        Assert.Equal(1, st.Reorder.Lost);
    }

    [Fact]
    public void ABurstLossUsesPlcThenFec()
    {
        var x = Signals.VoiceLike(60);
        var pk = PipelineHelpers.Packets(x, 60);
        var h = new RxHarness();
        for (var i = 0; i < pk.Count; i++)
        {
            if (i is < 30 or > 32) h.Step(PipelineHelpers.Voice(7, pk[i].Seq, pk[i].Opus));
        }
        var st = h.Rx.Stats()[0];
        Assert.Equal(2, st.PlcFrames);
        Assert.Equal(1, st.FecRecovered);
    }

    [Fact]
    public void TalkingEdgesReachTheBoard()
    {
        var src = new SineSource(300);
        var pk = PipelineHelpers.Packets(src.Next(960 * 10), 10);
        var h = new RxHarness();
        foreach (var (seq, p) in pk.Take(5)) h.Step(PipelineHelpers.Voice(9, seq, p, VoiceContext.Whisper));
        Assert.Equal(new Dictionary<uint, VoiceContext> { [9] = VoiceContext.Whisper }, h.Board.Snapshot());
        h.Step(PipelineHelpers.Voice(9, pk[5].Seq, [], VoiceContext.Whisper, term: true));
        Assert.Empty(h.Board.Snapshot());
        Assert.Equal([true, false], h.Rx.TakeEdges().Select(e => e.On));
    }

    [Fact]
    public void DeafenAndLocalMuteDropAudio()
    {
        var src = new SineSource(300);
        var pk = PipelineHelpers.Packets(src.Next(960 * 40), 40);
        var h = new RxHarness();
        var s = new ListenSettings { Muted = new HashSet<uint> { 7 } };
        h.Rx.Apply(s);
        foreach (var (seq, p) in pk.Take(20)) h.Step(PipelineHelpers.Voice(7, seq, p));
        Assert.All(h.Out, v => Assert.Equal(0f, v));
        Assert.Empty(h.Board.Snapshot());
        s = s with { Muted = new HashSet<uint>(), Deafened = true };
        h.Rx.Apply(s);
        foreach (var (seq, p) in pk.Skip(20)) h.Step(PipelineHelpers.Voice(7, seq, p));
        Assert.All(h.Out, v => Assert.Equal(0f, v));
    }

    [Fact]
    public void APrioritySpeakerDucksTheOthers()
    {
        var a = new SineSource(300, 0.2f);
        var pa = PipelineHelpers.Packets(a.Next(960 * 60), 60);
        var h = new RxHarness();
        h.Rx.Apply(new ListenSettings
        {
            Priority = new HashSet<uint> { 2 },
            Volume = new Dictionary<uint, float> { [1] = 0.5f },
        });
        foreach (var (seq, p) in pa.Take(10)) h.Step(PipelineHelpers.Voice(1, seq, p));
        var slot1 = h.Rx.Stats().First(x => x.Session == 1).Slot;
        Assert.Equal(0.5f, h.Mixer.Gain(slot1));
        // Session 2 (priority) starts talking: 1 is ducked.
        var i = 0;
        foreach (var (seq, p) in pa.Skip(10).Take(10))
        {
            h.Step(PipelineHelpers.Voice(1, seq, p), PipelineHelpers.Voice(2, (ushort)(5000 + 2 * i), p));
            i++;
        }
        Assert.True(Math.Abs(h.Mixer.Gain(slot1) - 0.5f * MixerTuning.DuckGain) < 1e-6);
        var slot2 = h.Rx.Stats().First(x => x.Session == 2).Slot;
        Assert.Equal(1f, h.Mixer.Gain(slot2));
        // 2 goes quiet: after the talking timeout 1 comes back.
        foreach (var (seq, p) in pa.Skip(20).Take(20)) h.Step(PipelineHelpers.Voice(1, seq, p));
        Assert.Equal(0.5f, h.Mixer.Gain(slot1));
    }

    [Fact]
    public void LoopbackEncodeThenDecodeLocally()
    {
        var port = new LoopbackVoicePort(99);
        var inbox = new VoiceInbox();
        port.SetVoiceReceiver(new InboxReceiver(inbox));
        using var p = new TransmitPipeline(new TransmitLevels(), () => port);
        p.Apply(new TransmitSettings { Auto = false, Mode = GateMode.Ptt, PttDown = true });
        var h = new RxHarness();
        var src = new SineSource(523, 0.3f);
        for (var k = 0; k < 80; k++)
        {
            p.FeedFrame(src.Next(960));
            h.Rx.ReceiveAll(inbox, h.Now);
            h.Step();
        }
        var tail = h.Slice(20 * 960, 80 * 960);
        Assert.True(Goertzel.Purity(tail, 523, 48_000) > 0.9);
        Assert.Equal(80, port.SentFrames);
    }
}
