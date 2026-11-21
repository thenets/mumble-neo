using Neo.Audio;
using Neo.Core;
using Neo.Native.Tests;

namespace Neo.Live.Tests;

/// <summary>
/// Camera video through the whole live stack against a real server:
/// LiveEngine's camera API over CameraBridge (the synthetic camera, libvpx,
/// libneo), from one app to another that watches it and gets decoded
/// pictures in its sink.
/// </summary>
[Collection(LiveServerCollection.Name)]
[Trait("Category", "Server")]
public sealed class LiveCameraTests(LiveServer live) : IAsyncLifetime
{
    private static int _names;
    private readonly List<LiveClient> _clients = [];

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        foreach (var c in _clients) await c.DisposeAsync();
    }

    private async Task<LiveClient> Client(string prefix, bool camera)
    {
        var c = await LiveClient.Create($"{prefix}{Interlocked.Increment(ref _names)}",
            new VirtualDeviceOptions { Clock = VirtualClock.RealTime, Capture = CaptureSource.Silence() }, capture: false,
            cameras: camera ? new Neo.Video.SyntheticCameraDevices() : null);
        _clients.Add(c);
        return c;
    }

    private sealed class Sink : ICameraFrameSink
    {
        private readonly Dictionary<uint, int> _counts = [];

        public void CameraFrame(uint session, VideoFrame frame)
        {
            lock (_counts) _counts[session] = _counts.GetValueOrDefault(session) + 1;
            frame.Dispose();
        }

        public void CameraEnded(uint session) { }

        public int Count(uint session)
        {
            lock (_counts) return _counts.GetValueOrDefault(session);
        }
    }

    [ServerFact]
    public async Task OneAppsCameraIsDecodedInAnother()
    {
        var alice = await Client("alice", camera: true);
        var cert = await alice.JoinWithTofu(live.Address);
        var bob = await Client("bob", camera: false);
        await bob.Join(live.Address, cert.Fingerprint);
        Assert.True(await alice.On(e => e.CameraSupport.Encode), "alice cannot send");
        var bobSupport = await bob.On(e => e.CameraSupport);
        Assert.True(bobSupport is { Encode: false, Decode: true }, bobSupport.ToString());

        var aliceSink = new Sink();
        var bobSink = new Sink();
        await alice.On(e => e.SetCameraSink(aliceSink));
        await bob.On(e => e.SetCameraSink(bobSink));

        var started = await alice.OnAsync(e => e.StartCameraAsync(new CameraStartRequest("", CameraQuality.Low)));
        Assert.True(started.IsSuccess, started.ToString());
        var live1 = Assert.IsType<LocalCameraState.Live>(await alice.On(e => e.LocalCamera));
        Assert.Equal("synthetic", live1.Device);
        var aliceSession = (await alice.World()).Session!.Value;

        // Bob sees her camera in the roster, wants it with the tile it would be drawn in.
        await bob.WaitForWorld(w => w.Users.Get(aliceSession)?.Camera is not null, "alice's camera in bob's roster");
        await bob.On(e => e.SetCameraWatch([new CameraWant(aliceSession, CameraQuality.Auto, 640, 360)]));
        var deadline = DateTime.UtcNow.AddSeconds(20);
        while (bobSink.Count(aliceSession) < 10 && DateTime.UtcNow < deadline) await Task.Delay(50);
        Assert.True(bobSink.Count(aliceSession) >= 10, $"bob decoded {bobSink.Count(aliceSession)} pictures");
        // Alice's own preview, never through the server.
        Assert.True(aliceSink.Count(CameraFrames.Self) > 0);
        var stats = await bob.WaitFor<EngineEvent.CameraStats>(s => s.Value.Incoming.Get(aliceSession) is { Frames: > 0 });
        Assert.True(stats.Value.Incoming[aliceSession].Width > 0);
        Assert.Equal(0, alice.Stack.Camera!.Sender.Stats.Rejected);

        // Off: the roster says so on both sides.
        await alice.On(e => e.StopCamera());
        Assert.Equal(LocalCameraState.Off, await alice.On(e => e.LocalCamera));
        await bob.WaitForWorld(w => w.Users.Get(aliceSession) is { Camera: null }, "alice's camera ending");
    }
}
