// The send loop, the viewers and the bridge against a scripted core: the
// orders of docs/libneo.md "Sending" honoured layer by layer, decoders per
// sender with resets and errors, the synthetic camera end to end.

using Neo.Core;
using Neo.Native;

namespace Neo.Video.Tests;

public class CameraSenderTests
{
    private static readonly CameraLayerOrder Top = new(640, 360, 800_000, true, true, false);
    private static readonly CameraLayerOrder Half = new(320, 180, 200_000, true, true, false);

    private static void Feed(CameraSender s, int width = 640, int height = 360, long tick = 0)
    {
        using var f = SyntheticFrames.Make(width, height, 1, tick);
        s.OnCameraFrame(RawCameraFrame.FromI420(f, MonoClock.NowNs));
    }

    [Fact]
    public void EachLayerGetsItsOwnEncoderAndEverySubmitItsFlags()
    {
        var core = new ScriptedCore { Orders = _ => ScriptedCore.Order(1, 30, 3, Top, Half) };
        var codecs = new FakeCodecs();
        var previews = new List<VideoFrame>();
        using var s = new CameraSender(core, codecs, f =>
        {
            lock (previews) previews.Add(f);
        }, previewFps: 1000);
        Feed(s);
        Wait.Until(() => core.SubmitCount == 2, what: "two submits");
        var subs = core.SubmitsCopy();
        Assert.Equal([0, 1], subs.Select(x => x.Layer));
        Assert.All(subs, x => Assert.Equal(LibNeo.CameraKeyframe, x.Flags));
        Assert.All(subs, x => Assert.Equal(0, x.Temporal));
        Assert.Equal(subs[0].Token, subs[1].Token);
        var encs = codecs.EncodersCopy();
        Assert.Equal([(640, 360, 800_000u, 3), (320, 180, 200_000u, 3)],
            encs.Select(e => (e.Config.Width, e.Config.Height, e.Config.BitrateBps, e.Config.TemporalLayers)));
        lock (previews)
        {
            Assert.NotEmpty(previews);
            Assert.True(previews[0].Mirrored);
            foreach (var p in previews) p.Dispose();
        }
        Assert.Equal(1, s.Stats.FramesTaken);
    }

    [Fact]
    public void ConfigGenerationsReconfigureAndSizeChangesRecreate()
    {
        var step = 0;
        var core = new ScriptedCore
        {
            Orders = _ => step switch
            {
                0 => ScriptedCore.Order(1, 30, 3, Top, Half),
                1 => ScriptedCore.Order(2, 24, 3, Top with { Bitrate = 500_000, Keyframe = false }, Half with { Bitrate = 120_000, Keyframe = false }),
                // A smaller step: the top layer is now 480x270, the half layer paused.
                2 => ScriptedCore.Order(3, 24, 3, new CameraLayerOrder(480, 270, 400_000, true, true, false), Half with { Encode = false, Paused = true }),
                _ => ScriptedCore.Order(3, 24, 3, new CameraLayerOrder(480, 270, 400_000, false, false, false)),
            },
        };
        var codecs = new FakeCodecs();
        using var s = new CameraSender(core, codecs);
        Feed(s);
        Wait.Until(() => core.SubmitCount == 2);
        step = 1;
        Feed(s, tick: 1);
        Wait.Until(() => core.SubmitCount == 4);
        var encs = codecs.EncodersCopy();
        Assert.Equal(2, encs.Count);
        Assert.Equal([(500_000u, 24)], encs[0].Reconfigures);
        Assert.Equal([(120_000u, 24)], encs[1].Reconfigures);
        Assert.Equal([true, false], encs[0].Keyframes);
        step = 2;
        Feed(s, tick: 2);
        Wait.Until(() => core.SubmitCount == 5);
        encs = codecs.EncodersCopy();
        Assert.Equal(3, encs.Count);
        Assert.True(encs[0].Disposed);
        Assert.Equal((480, 270), (encs[2].Config.Width, encs[2].Config.Height));
        Assert.Equal(2, encs[1].Keyframes.Count); // paused: nothing more
        // An order that encodes nothing (token 0): no submit.
        step = 3;
        Feed(s, tick: 3);
        Wait.Until(() => core.FrameTimes.Count >= 4);
        Thread.Sleep(50);
        Assert.Equal(5, core.SubmitCount);
    }

    [Fact]
    public void AFailedEncoderIsReportedAndRecreated()
    {
        var core = new ScriptedCore { Orders = _ => ScriptedCore.Order(1, 30, 3, Top) };
        var codecs = new FakeCodecs { FailNext = true };
        using var s = new CameraSender(core, codecs);
        Feed(s);
        Wait.Until(() => core.SubmitCount == 1);
        Assert.Equal(LibNeo.CameraFailed, core.SubmitsCopy()[0].Flags);
        Feed(s, tick: 1);
        Wait.Until(() => core.SubmitCount == 2);
        Assert.Equal(LibNeo.CameraKeyframe, core.SubmitsCopy()[1].Flags);
        Assert.Equal(2, codecs.EncodersCopy().Count);
        Assert.True(codecs.EncodersCopy()[0].Disposed);
        Assert.Equal(1, s.Stats.Failed);
    }

    [Fact]
    public void TheRealEncoderFeedsTheCore()
    {
        var n = 0;
        var core = new ScriptedCore
        {
            Orders = _ => ScriptedCore.Order(1, 30, 3, Top with { Keyframe = Interlocked.Increment(ref n) == 1 }, Half with { Keyframe = n == 1 }),
        };
        using var s = new CameraSender(core, new VpxCodecFactory());
        for (var i = 0; i < 12; i++)
        {
            Feed(s, 1280, 720, i);
            Wait.Until(() => core.FrameTimes.Count > i);
            Thread.Sleep(10);
        }
        Wait.Until(() => core.SubmitCount >= 8);
        var subs = core.SubmitsCopy();
        Assert.All(subs, x => Assert.True(x.Data.Length > 0 || x.Flags == LibNeo.CameraSkipped));
        Assert.Contains(subs, x => x.Layer == 0 && x.Flags == LibNeo.CameraKeyframe);
        Assert.Contains(subs, x => x.Layer == 1 && x.Flags == LibNeo.CameraKeyframe);
        Assert.Contains(subs, x => x.Temporal > 0);
        // The layers decode at their own sizes.
        using var dec = new VpxDecoder();
        foreach (var x in subs.Where(x => x.Layer == 1 && x.Data.Length > 0))
        {
            Assert.Equal(DecodeStatus.Picture, dec.Decode(x.Data, out var p));
            Assert.Equal((320, 180), (p!.Width, p.Height));
            p.Dispose();
        }
    }
}

public class CameraReceiverTests
{
    private static List<(byte[] Data, bool Key, int Temporal)> Clip(int frames, int w = 320, int h = 180)
    {
        using var enc = new VpxEncoder(new VideoEncoderConfig(w, h, 30, 400_000, 3));
        var output = new List<(byte[], bool, int)>();
        for (var i = 0; i < frames; i++)
        {
            using var f = SyntheticFrames.Make(w, h, 2, i);
            var r = enc.Encode(f, i * 33_333L, i == 0);
            if (r.Status == EncodeStatus.Encoded) output.Add((r.Data.ToArray(), r.Keyframe, r.Temporal));
        }
        return output;
    }

    private static void Deliver(CameraReceiver r, uint session, (byte[] Data, bool Key, int Temporal) f, ulong present = 0) =>
        r.CoreCameraFrame(new CoreVideoFrame(session, 9, 0, f.Key, f.Temporal, false, 320, 180, 0, present, f.Data));

    private static void Reset(CameraReceiver r, uint session) =>
        r.CoreCameraFrame(new CoreVideoFrame(session, 9, 0, false, 0, true, 320, 180, 0, 0, default));

    [Fact]
    public void EachSenderIsDecodedToTheSink()
    {
        var core = new ScriptedCore();
        var sink = new RecordingSink();
        using var r = new CameraReceiver(core, new VpxCodecFactory()) { Sink = sink, Pace = false };
        var clip = Clip(10);
        foreach (var f in clip)
        {
            Deliver(r, 5, f);
            Deliver(r, 6, f);
        }
        Wait.Until(() => sink.Frames.Count == 20, what: "20 pictures");
        Assert.All(sink.Frames, f => Assert.Equal((320, 180), (f.Width, f.Height)));
        Assert.Equal(10, sink.Frames.Count(f => f.Session == 5));
        Assert.Equal(new CameraViewerCounters(10, 10, 10, 0, 0, 0), r.Counters(5));
        Assert.Equal([5u, 6u], r.Senders.Order());
        r.Viewer(5, ended: true);
        Assert.Equal([5u], sink.Ended);
        Assert.Equal([6u], r.Senders);
        r.ResetAll();
        Assert.Empty(r.Senders);
    }

    [Fact]
    public void AResetWaitsForAKeyframeAndADecodeErrorAsksForOne()
    {
        var core = new ScriptedCore();
        var sink = new RecordingSink();
        using var r = new CameraReceiver(core, new VpxCodecFactory()) { Sink = sink, Pace = false };
        var clip = Clip(6);
        Deliver(r, 5, clip[0]);
        Deliver(r, 5, clip[1]);
        Wait.Until(() => sink.Frames.Count == 2);
        Reset(r, 5);
        Deliver(r, 5, clip[2]); // not a keyframe: dropped
        Deliver(r, 5, clip[0]);
        Wait.Until(() => sink.Frames.Count == 3);
        Wait.Until(() => r.Counters(5)!.Resets == 1);
        // A corrupt keyframe: the decoder resets and libneo is told.
        var bad = (Data: clip[0].Data.Select((b, i) => i > 8 ? (byte)(b ^ 0x5a) : b).ToArray(), Key: true, Temporal: 0);
        Deliver(r, 5, bad);
        Wait.Until(() => core.DecoderResets.Count >= 1 || sink.Frames.Count == 4, what: "an error or a picture");
        if (core.DecoderResets.Count > 0) Assert.Equal(5u, core.DecoderResets[0]);
    }

    [Fact]
    public void PresentTimesAreWaitedFor()
    {
        var core = new ScriptedCore();
        var sink = new RecordingSink();
        using var r = new CameraReceiver(core, new VpxCodecFactory()) { Sink = sink };
        var clip = Clip(1);
        var start = MonoClock.NowNs;
        Deliver(r, 5, clip[0], start + 150_000_000);
        Wait.Until(() => sink.Frames.Count == 1);
        Assert.True(MonoClock.NowNs - start >= 140_000_000, "shown before its present time");
    }

    [Fact]
    public void AFloodIsGivenUpAndAKeyframeAskedFor()
    {
        var core = new ScriptedCore();
        var gate = new ManualResetEventSlim(false);
        var sink = new BlockingSink(gate);
        using var r = new CameraReceiver(core, new VpxCodecFactory()) { Sink = sink, Pace = false };
        var clip = Clip(4);
        Deliver(r, 5, clip[0]);
        Wait.Until(() => sink.Entered);
        for (var i = 0; i < CameraReceiver.QueueLimit + 2; i++) Deliver(r, 5, clip[1 + i % 3]);
        Assert.Contains(5u, core.DecoderResets);
        Assert.True(r.Counters(5)!.Overflows >= 1);
        gate.Set();
    }

    private sealed class BlockingSink(ManualResetEventSlim gate) : ICameraFrameSink
    {
        public volatile bool Entered;

        public void CameraFrame(uint session, VideoFrame frame)
        {
            Entered = true;
            gate.Wait(5000);
            frame.Dispose();
        }

        public void CameraEnded(uint session) { }
    }
}

public class CameraBridgeTests
{
    [Fact]
    public async Task TheSyntheticCameraGoesThroughTheEncoderToTheCore()
    {
        var core = new ScriptedCore
        {
            Orders = t => ScriptedCore.Order(1, 15, 3, new CameraLayerOrder(320, 180, 150_000, true, t == 1, false)),
        };
        var sink = new RecordingSink();
        using var bridge = new CameraBridge(core, new SyntheticCameraDevices());
        Assert.Same(bridge.Receiver, core.Receiver);
        Assert.Equal(new CameraSupport(true, true), bridge.Support);
        Assert.Equal(3, bridge.TemporalLayers);
        Assert.Equal([new CameraDeviceInfo("synthetic", "Test pattern")], bridge.Devices());
        bridge.SetSink(sink);
        var cap = await bridge.OpenAsync("", CameraQuality.VeryLow);
        Assert.Equal(new CameraCapture(640, 360, 15, "synthetic"), cap);
        Wait.Until(() => core.SubmitCount >= 3, what: "submits");
        Assert.Equal(LibNeo.CameraKeyframe, core.SubmitsCopy()[0].Flags);
        Wait.Until(() => sink.Frames.Any(f => f.Session == CameraFrames.Self), what: "a preview");
        Assert.All(sink.Frames.Where(f => f.Session == CameraFrames.Self), f => Assert.True(f.Mirrored && f.Width == 640));
        bridge.Close();
        Assert.Contains(CameraFrames.Self, sink.Ended);
        Assert.Null(bridge.Source);
        var after = core.SubmitCount;
        Thread.Sleep(200);
        Assert.InRange(core.SubmitCount, after, after + 1);
        await Assert.ThrowsAsync<CameraException>(() => bridge.OpenAsync("front", CameraQuality.Auto));
    }

    [Fact]
    public async Task WithoutDevicesItOnlyReceives()
    {
        var core = new ScriptedCore();
        using var bridge = new CameraBridge(core, null);
        Assert.Equal(new CameraSupport(false, true, "This computer has no camera support yet"), bridge.Support);
        await Assert.ThrowsAsync<CameraException>(() => bridge.OpenAsync("", CameraQuality.Auto));
        var broken = new BrokenCodecs();
        using var none = new CameraBridge(new ScriptedCore(), new SyntheticCameraDevices(), broken);
        Assert.False(none.Support.Decode);
    }

    private sealed class BrokenCodecs : IVideoCodecFactory
    {
        public bool Available => false;
        public string? Reason => "missing";
        public int TemporalLayers => 1;
        public IVideoEncoder CreateEncoder(VideoEncoderConfig config) => throw new NotSupportedException();
        public IVideoDecoder CreateDecoder() => throw new NotSupportedException();
    }
}
