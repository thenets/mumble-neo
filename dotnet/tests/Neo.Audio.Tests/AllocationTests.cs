// Real-time discipline (new on Windows, where the GC is the risk): the
// steady-state per-frame paths of the transmit and receive pipelines, and
// the device callbacks, allocate nothing. Measured with
// GC.GetAllocatedBytesForCurrentThread across N frames after a warm-up.
namespace Neo.Audio.Tests;

/// <summary>Runs alone: other tests' allocations trigger GCs, which skew the per-thread counter.</summary>
[CollectionDefinition("allocations", DisableParallelization = true)]
public class AllocationCollection;

internal static class AllocMeter
{
    /// <summary>
    /// Bytes the body allocated on this thread, the least over a few
    /// attempts. The runtime itself allocates now and then on whatever thread
    /// happens to be running: tiered compilation creates its background
    /// worker from the thread that crossed a call-count threshold (about
    /// 4.8 KB), and a GC retires the thread's allocation context so the
    /// counter can report part of an unused 8 KB quantum. Neither repeats
    /// right away, while a real per-frame allocation shows up in every
    /// attempt, so the minimum is the honest figure.
    /// </summary>
    public static long Measure(Action body, int attempts = 5)
    {
        var least = long.MaxValue;
        for (var i = 0; i < attempts; i++)
        {
            var before = GC.GetAllocatedBytesForCurrentThread();
            body();
            least = Math.Min(least, GC.GetAllocatedBytesForCurrentThread() - before);
            if (least == 0) break;
            Thread.Sleep(200); // let tier-up and a pending GC settle
        }
        return least;
    }
}

[Collection("allocations")]
public class AllocationTests
{
    /// <summary>A port that only counts (the test must not allocate either).</summary>
    private sealed class CountingPort : IVoicePort
    {
        public int Sent;
        public int Terminators;

        public VoiceSendResult SendVoice(in OutboundVoiceFrame f)
        {
            Sent++;
            if ((f.Flags & VoiceFlags.Terminator) != 0) Terminators++;
            return VoiceSendResult.Sent;
        }

        public void SetVoiceReceiver(IVoiceReceiver? r) { }
    }

    private static long Measure(Action body) => AllocMeter.Measure(body);

    [Fact]
    public void TransmitPipelineAllocatesNothingPerFrame()
    {
        var port = new CountingPort();
        using var p = new TransmitPipeline(new TransmitLevels(), () => port, 0);
        // Automatic audio, VAD, a resampled input: every stage of the TX path runs.
        p.Apply(new TransmitSettings { Auto = true });
        p.SetInputRate(44_100);
        var voice = Signals.VoiceLike(400, 44_100);
        var silence = new float[441];
        var chunk = 441; // 10 ms at 44.1 kHz
        var pos = 0;
        void Run(int chunks)
        {
            for (var i = 0; i < chunks; i++)
            {
                // Alternate talk and silence so the gate opens and closes (pre-roll, terminators).
                if ((i / 100) % 2 == 0)
                {
                    if (pos + chunk > voice.Length) pos = 0;
                    p.Feed(voice.AsSpan(pos, chunk));
                    pos += chunk;
                }
                else
                {
                    p.Feed(silence);
                }
            }
        }
        Run(600); // warm-up (JIT, first-use paths)
        var sentBefore = port.Sent;
        var bytes = Measure(() => Run(1200));
        Assert.True(port.Sent > sentBefore, "the gate never opened: the test measured nothing");
        Assert.True(p.Stats.Terminators > 0, "the gate never closed: the test measured nothing");
        Assert.Equal(0, bytes);

        // PTT with a held target and the frame entry point, as the test tone uses it.
        p.Apply(new TransmitSettings { Auto = false, Mode = GateMode.Ptt, PttDown = true, Target = 3 });
        var frame = Signals.Frame(Signals.VoiceLike(1), 0);
        for (var i = 0; i < 50; i++) p.FeedFrame(frame);
        Assert.Equal(0, Measure(() =>
        {
            for (var i = 0; i < 500; i++) p.FeedFrame(frame);
        }));
    }

    [Fact]
    public void ReceivePipelineAllocatesNothingPerFrame()
    {
        var mixer = new MixerStorage(8);
        var rx = new ReceivePipeline(mixer, new TalkingBoard(8));
        var inbox = new VoiceInbox(256);
        var x = Signals.VoiceLike(50);
        var packets = PipelineHelpers.Packets(x, 50).Select(p => p.Opus).ToArray();
        var render = new float[480];
        var now = 0.0;
        ushort seq = 0;
        var k = 0;
        void Step(int frames, bool withLoss)
        {
            for (var f = 0; f < frames; f++)
            {
                // Two speakers; every 17th frame of the first one is lost (the reorder
                // hold, loss mark and FEC paths).
                var lose = withLoss && f % 17 == 5;
                if (!lose)
                {
                    var h1 = new ReceivedVoice(1, VoiceContext.Normal, VoiceFlags.None, seq, null, 0, false);
                    inbox.Push(h1, packets[k % packets.Length]);
                }
                var h2 = new ReceivedVoice(2, VoiceContext.Whisper, VoiceFlags.None, (ushort)(seq + 3000), null, 0, false);
                inbox.Push(h2, packets[(k + 7) % packets.Length]);
                rx.ReceiveAll(inbox, now);
                rx.Tick(now);
                for (var h = 0; h < 2; h++)
                {
                    rx.Fill(480 + 128, now);
                    mixer.Core.Render(render);
                    now += 10;
                }
                seq += 2;
                k++;
            }
        }
        Step(100, false); // warm-up: speakers get their slots, decoders and buffers
        Step(100, true);
        var bytes = Measure(() => Step(1000, true));
        var stats = rx.Stats();
        Assert.Equal(2, stats.Count);
        Assert.True(stats[0].FecRecovered > 0, "no FEC path exercised");
        Assert.True(stats[0].FramesDecoded > 1000);
        Assert.Equal(0, bytes);
    }

    [Fact]
    public void DeviceCallbacksAllocateNothing()
    {
        var capture = new CaptureStorage();
        var mixer = new MixerStorage(4);
        mixer.Activate(0, 0.5f);
        var dev = new VirtualAudioDevice(new VirtualDeviceOptions
        {
            Capture = CaptureSource.Tone(440),
            InputChannels = 2,
            OutputChannels = 2,
        });
        using var engine = new AudioEngine(dev, capture, mixer);
        engine.Start();
        var o = new float[480];
        var drain = new float[4096];
        var feed = Signals.Dc(0.1f, 480);
        for (var i = 0; i < 20; i++)
        {
            mixer.Core.Ring(0).Write(feed);
            dev.Advance(o);
            capture.Ring.Read(drain);
        }
        Assert.Equal(0, Measure(() =>
        {
            for (var i = 0; i < 500; i++)
            {
                mixer.Core.Ring(0).Write(feed);
                dev.Advance(o);
                capture.Ring.Read(drain);
            }
        }));
        Assert.True(Math.Abs(o[100] - 0.05f) < 1e-6);
    }

    // The opus span paths the pipelines use (moved here from the codec tests: it measures allocations).
    [Fact]
    public void SpanEncodeAndDecodeDoNotAllocate()
    {
        using var enc = new OpusVoiceEncoder();
        using var dec = new OpusVoiceDecoder();
        var x = Signals.VoiceLike(20);
        var packet = new byte[OpusVoice.MaxPacket];
        var pcm = new float[960];
        for (var k = 0; k < 5; k++)
        {
            var n = enc.Encode(x.AsSpan(k * 960, 960), packet);
            dec.Decode(packet.AsSpan(0, n), pcm);
            dec.DecodeFec(packet.AsSpan(0, n), pcm);
            dec.Conceal(pcm);
            OpusPacket.Samples(packet.AsSpan(0, n));
        }
        Assert.Equal(0, AllocMeter.Measure(() =>
        {
            for (var k = 5; k < 20; k++)
            {
                var n = enc.Encode(x.AsSpan(k * 960, 960), packet);
                dec.Decode(packet.AsSpan(0, n), pcm);
                dec.DecodeFec(packet.AsSpan(0, n), pcm);
                dec.Conceal(pcm);
                OpusPacket.Samples(packet.AsSpan(0, n));
            }
        }));
    }
}
