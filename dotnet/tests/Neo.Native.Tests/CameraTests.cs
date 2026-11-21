// Camera video through the binding: the struct layouts libneo.h fixes, the
// calls without a connection, and a real server carrying a synthetic camera
// (libvpx-encoded by Neo.Video's send loop, validated by libneo) from one
// client to another that watches and decodes it.

using System.Runtime.InteropServices;
using Google.Protobuf;
using Libneo.V1;
using Neo.V1;
using Neo.Video;
using CameraFrames = Neo.Core.CameraFrames;
using ICameraFrameSink = Neo.Core.ICameraFrameSink;
using VideoFrame = Neo.Core.VideoFrame;

namespace Neo.Native.Tests;

public class CameraAbiTests
{
    // The layouts of libneo.h on the 64-bit targets (abi_check.c checks the C side).
    [Fact]
    public void StructLayoutsMatchTheHeader()
    {
        Assert.Equal(48, Marshal.SizeOf<NeoVideoFrame>());
        Assert.Equal(8, (int)Marshal.OffsetOf<NeoVideoFrame>(nameof(NeoVideoFrame.Layer)));
        Assert.Equal(12, (int)Marshal.OffsetOf<NeoVideoFrame>(nameof(NeoVideoFrame.Width)));
        Assert.Equal(16, (int)Marshal.OffsetOf<NeoVideoFrame>(nameof(NeoVideoFrame.TimestampUs)));
        Assert.Equal(24, (int)Marshal.OffsetOf<NeoVideoFrame>(nameof(NeoVideoFrame.PresentMonoNs)));
        Assert.Equal(32, (int)Marshal.OffsetOf<NeoVideoFrame>(nameof(NeoVideoFrame.Data)));
        Assert.Equal(40, (int)Marshal.OffsetOf<NeoVideoFrame>(nameof(NeoVideoFrame.Len)));
        Assert.Equal(24, Marshal.SizeOf<NeoCameraCallbacks>());
        Assert.Equal(12, Marshal.SizeOf<NeoCameraLayerOrder>());
        Assert.Equal(8, (int)Marshal.OffsetOf<NeoCameraLayerOrder>(nameof(NeoCameraLayerOrder.Encode)));
        Assert.Equal(44, Marshal.SizeOf<NeoCameraOrder>());
        Assert.Equal(12, (int)Marshal.OffsetOf<NeoCameraOrder>(nameof(NeoCameraOrder.Fps)));
        Assert.Equal(16, (int)Marshal.OffsetOf<NeoCameraOrder>(nameof(NeoCameraOrder.Encode)));
        Assert.Equal(20, (int)Marshal.OffsetOf<NeoCameraOrder>(nameof(NeoCameraOrder.Layer0)));
        Assert.Equal(32, (int)Marshal.OffsetOf<NeoCameraOrder>(nameof(NeoCameraOrder.Layer1)));
        Assert.Equal(32, Marshal.SizeOf<NeoVpxEncConfig>());
        Assert.Equal(48, Marshal.SizeOf<NeoVpxImage>());
    }

    [Fact]
    public void CameraCallsWithoutAConnection()
    {
        using var off = new LibNeoClient(new ClientConfig { ClientName = "Neo.Native.Tests" });
        Assert.False(off.CameraEnabled);
        using var c = new LibNeoClient(new ClientConfig { ClientName = "Neo.Native.Tests", Camera = true });
        Assert.True(c.CameraEnabled);
        Assert.Equal(LibNeo.EState, c.CameraFrame(0, out var order));
        Assert.Equal(0, order.LayerCount);
        Assert.Equal(LibNeo.EState, c.CameraSubmit(1, 0, 0, 0, new byte[] { 1 }));
        Assert.Equal(LibNeo.EInval, c.CameraSubmit(1, 2, 0, 0, new byte[] { 1 }));
        Assert.Equal(LibNeo.EState, Assert.Throws<LibNeoException>(() => c.CameraWatch(new CameraWatchSet())).Code);
        Assert.Equal(LibNeo.EState, Assert.Throws<LibNeoException>(() =>
            c.CameraStart(new CameraStartOptions { CaptureWidth = 640, CaptureHeight = 360, CaptureFps = 30 })).Code);
        Assert.Equal(LibNeo.EState, c.CameraDecoderReset(5)); // not connected
        c.CameraStop();
        c.Close();
        Assert.Equal(LibNeo.EClosed, c.CameraFrame(0, out _));
    }

    [Fact]
    public void MonoClockAdvances()
    {
        var a = MonoClock.NowNs;
        Thread.Sleep(5);
        Assert.InRange(MonoClock.NowNs - a, 4_000_000UL, 2_000_000_000UL);
    }
}

/// <summary>Counts pictures per session (from the receiver's threads).</summary>
internal sealed class CountingSink : ICameraFrameSink
{
    private readonly Dictionary<uint, (int Count, int Width, int Height)> _seen = [];
    public readonly List<uint> Ended = [];

    public void CameraFrame(uint session, VideoFrame frame)
    {
        lock (_seen)
        {
            var c = _seen.GetValueOrDefault(session);
            _seen[session] = (c.Count + 1, frame.Width, frame.Height);
        }
        frame.Dispose();
    }

    public void CameraEnded(uint session)
    {
        lock (_seen) Ended.Add(session);
    }

    public (int Count, int Width, int Height) Of(uint session)
    {
        lock (_seen) return _seen.GetValueOrDefault(session);
    }
}

[Collection(ServerCollection.Name)]
[Trait("Category", "Server")]
public sealed class CameraServerTests(ServerFixture server) : IDisposable
{
    private static int _names;
    private readonly List<IDisposable> _owned = [];

    public void Dispose()
    {
        for (var i = _owned.Count - 1; i >= 0; i--) _owned[i].Dispose();
    }

    private static string Name(string prefix) => $"{prefix}{Interlocked.Increment(ref _names)}";

    private (LibNeoClient Client, EventTap Tap) NewClient()
    {
        var key = EcdsaSigner.Generate();
        var client = new LibNeoClient(new ClientConfig
        {
            ClientName = "Neo.Native.Tests",
            ClientVersion = "test",
            IdentitySpki = ByteString.CopyFrom(key.Spki),
            Camera = true,
        }, key);
        _owned.Add(key);
        _owned.Add(client);
        return (client, new EventTap(client));
    }

    private async Task<byte[]> Pin()
    {
        var (c, tap) = NewClient();
        c.Connect(Options(Name("tofu"), null));
        var failed = await tap.WaitForPhase(Phase.Failed);
        return failed.UntrustedCert.Sha256.ToByteArray();
    }

    private ConnectOptions Options(string user, byte[]? pin) => new()
    {
        Address = server.Address,
        Username = user,
        E2Ee = true,
        AutoReconnect = true,
        PinnedCertSha256 = { pin is null ? [] : [ByteString.CopyFrom(pin)] },
    };

    [ServerFact]
    public async Task ASyntheticCameraReachesAWatcherDecoded()
    {
        var pin = await Pin();
        var (alice, aliceTap) = NewClient();
        var (bob, bobTap) = NewClient();
        var codecs = new VpxCodecFactory();
        Assert.True(codecs.Available, codecs.Reason);

        // Bob watches: a receiver with the real decoder, pictures counted.
        var sink = new CountingSink();
        var receiver = new CameraReceiver(bob, codecs) { Sink = sink };
        _owned.Add(receiver);
        bob.SetCameraReceiver(receiver);

        alice.Connect(Options(Name("alice"), pin));
        var a = await aliceTap.WaitForPhase(Phase.Connected);
        Assert.True(a.Server.Config.Camera?.Enabled == true, "the test server has cameras off");
        bob.Connect(Options(Name("bob"), pin));
        await bobTap.WaitForPhase(Phase.Connected);

        // Alice sends: the synthetic camera through the send loop.
        var sender = new CameraSender(alice, codecs);
        _owned.Add(sender);
        var source = new SyntheticCameraSource(640, 360, 30);
        _owned.Add(source);
        alice.CameraStart(new CameraStartOptions
        {
            CaptureWidth = 640, CaptureHeight = 360, CaptureFps = 30, Quality = CameraQuality.Low, TemporalLayers = 3,
        });
        var started = await aliceTap.WaitFor<LibNeoEvent.CameraEvent>(e => e.Camera.EventCase == CameraEvent.EventOneofCase.Started);
        Assert.True(started.Camera.Started.ShareId > 0);
        source.Start(sender);

        // Bob sees her camera in the roster, wants it, gets a viewer, then pictures.
        await bobTap.WaitForMessage(m => m.UserState is { Camera.ShareId: > 0 } u && u.Session == a.Session);
        bob.CameraWatch(new CameraWatchSet { Wants = { new CameraWant { Session = a.Session, Quality = CameraQuality.Auto, TileWidth = 640, TileHeight = 360 } } });
        var viewer = await bobTap.WaitFor<LibNeoEvent.CameraEvent>(e => e.Camera.EventCase == CameraEvent.EventOneofCase.Viewer && !e.Camera.Viewer.Ended);
        Assert.Equal(a.Session, viewer.Camera.Viewer.Session);
        var deadline = DateTime.UtcNow.AddSeconds(20);
        while (sink.Of(a.Session).Count < 15 && DateTime.UtcNow < deadline) await Task.Delay(50);
        var got = sink.Of(a.Session);
        Assert.True(got.Count >= 15, $"only {got.Count} pictures; sender {sender.Stats}; receiver {receiver.Counters(a.Session)}\n{server.Log[^Math.Min(server.Log.Length, 2000)..]}");
        Assert.Contains((got.Width, got.Height), new[] { (640, 360), (320, 180) });
        // Every frame passed libneo's VP9 validation.
        Assert.Equal(0, sender.Stats.Rejected);
        Assert.True(sender.Stats.Submitted > 0);
        Assert.Equal(0, receiver.Counters(a.Session)!.DecodeErrors);

        // Stats on both sides.
        var aStats = await aliceTap.WaitFor<LibNeoEvent.StatsEvent>(s => s.Stats.CameraSend is { } cs && cs.Layers.Count > 0 && cs.Layers[0].FramesEncoded > 0, 10_000);
        Assert.Equal(started.Camera.Started.ShareId, aStats.Stats.CameraSend.ShareId);
        await bobTap.WaitFor<LibNeoEvent.StatsEvent>(s => s.Stats.CameraView.Any(v => v.Session == a.Session && v.Frames > 0), 10_000);

        // Alice stops: Bob's viewer ends, and so do his pictures.
        source.Stop();
        alice.CameraStop();
        var ended = await bobTap.WaitFor<LibNeoEvent.CameraEvent>(e => e.Camera.EventCase == CameraEvent.EventOneofCase.Viewer && e.Camera.Viewer.Ended);
        Assert.Equal(a.Session, ended.Camera.Viewer.Session);
        receiver.Viewer(a.Session, ended: true);
        Assert.Contains(a.Session, sink.Ended);
        Assert.NotEqual(CameraFrames.Self, a.Session);
    }
}
