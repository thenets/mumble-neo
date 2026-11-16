using Neo.Audio;
using Neo.Core;
using Neo.Native.Tests;

namespace Neo.Live.Tests;

/// <summary>
/// The live stack against a real mumble-neo server: TOFU, sync, chat and
/// channels through LiveEngine; voice end to end between two stacks on
/// virtual audio devices; a server restart and Restore. One collection, so
/// they run one at a time (the restart must not cut another test short).
/// </summary>
[Collection(LiveServerCollection.Name)]
[Trait("Category", "Server")]
public sealed class LiveServerTests(LiveServer live) : IAsyncLifetime
{
    private static int _names;
    private readonly List<LiveClient> _clients = [];

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        foreach (var c in _clients) await c.DisposeAsync();
    }

    private static string Name(string prefix) => $"{prefix}{Interlocked.Increment(ref _names)}";

    /// <summary>A virtual device on the real clock: silence in (or a tone), the output optionally to a WAV file.</summary>
    private static VirtualDeviceOptions Device(CaptureSource? capture = null, string? record = null) => new()
    {
        Clock = VirtualClock.RealTime,
        Capture = capture ?? CaptureSource.Silence(),
        RecordPath = record,
    };

    private async Task<LiveClient> Client(string prefix, VirtualDeviceOptions? device = null, bool capture = true)
    {
        var c = await LiveClient.Create(Name(prefix), device ?? Device(), capture);
        _clients.Add(c);
        return c;
    }

    private static uint SideId(AppState w) => w.Channels.Values.Single(c => c.Name == LiveServer.SideChannel).Id;

    [ServerFact]
    public async Task ConnectsWithTofuSyncsChatsAndJoinsAChannel()
    {
        var alice = await Client("alice");
        var cert = await alice.JoinWithTofu(live.Address);
        Assert.Null(cert.ChangedFrom);
        Assert.NotNull(TrustPolicy.Bytes(cert.Fingerprint));

        // The sync: the tree with Side, yourself with your identity, the server's info.
        var snap = alice.Events.OfType<EngineEvent.Server>().Select(e => e.Event).OfType<ServerEvent.Sync>().Last().Snapshot;
        var w = await alice.World();
        Assert.Contains(snap.Channels, c => c.Name == LiveServer.SideChannel);
        Assert.Equal(snap.Session, w.Session);
        Assert.Equal(alice.Identity.Fingerprint, w.SelfUser?.Fingerprint);
        Assert.NotNull(await alice.On(e => e.ServerInfo));
        Assert.Equal(alice.Identity, await alice.OnAsync(e => e.IdentityAsync()));

        var bob = await Client("bob");
        await bob.Join(live.Address, cert.Fingerprint);
        await alice.WaitForWorld(x => x.Users.Values.Any(u => u.Name == bob.Name), "bob joining");

        // Chat in the channel both are in.
        var sent = await alice.OnAsync(e => e.SendAsync(new ClientCommand.Text("hello from Windows", Channels: new uint[] { 0 })));
        Assert.True(sent.IsSuccess, sent.ToString());
        var text = await bob.WaitFor<EngineEvent.Server>(e => e.Event is ServerEvent.Text { Message.Message: "hello from Windows" });
        Assert.Equal(w.Session, ((ServerEvent.Text)text.Event).Message.Actor);

        // A direct message.
        var bobSession = (await bob.World()).Session!.Value;
        var dm = await alice.OnAsync(e => e.SendAsync(new ClientCommand.Text("psst", Sessions: new[] { bobSession })));
        Assert.True(dm.IsSuccess, dm.ToString());
        await bob.WaitFor<EngineEvent.Server>(e => e.Event is ServerEvent.Text { Message.Message: "psst" });

        // Joining a channel: the server moves you, and the other side sees it.
        var side = SideId(w);
        var moved = await alice.OnAsync(e => e.SendAsync(new ClientCommand.UserState(new UserStateChange(Channel: side))));
        Assert.True(moved.IsSuccess, moved.ToString());
        await alice.WaitForWorld(x => x.SelfUser?.Channel == side, "alice in Side");
        await bob.WaitForWorld(x => x.Users.Values.Any(u => u.Name == alice.Name && u.Channel == side), "bob seeing alice in Side");
        Assert.Equal(side, await alice.On(e => e.Wants.LastChannel));

        // Disconnect: back to idle, and the other side sees the user leave.
        await alice.On(e => e.Disconnect());
        Assert.Equal(new ConnectionStatus.Idle(), await alice.On(e => e.Status));
        await bob.WaitForWorld(x => x.Users.Values.All(u => u.Name != alice.Name), "alice leaving");
    }

    [ServerFact]
    public async Task VoiceGoesFromOneStackToTheOtherEndToEnd()
    {
        const double hz = 660;
        var dir = Path.Combine(AppContext.BaseDirectory, "live-voice");
        Directory.CreateDirectory(dir);
        var wav = Path.Combine(dir, $"{Guid.NewGuid():N}.wav");

        var pin = await Pin();
        var talker = await Client("talker", Device(CaptureSource.Tone(hz, 0.3f)));
        var listener = await Client("listener", Device(capture: null, record: wav), capture: false);
        // A steady sine is not voiced to the automatic level (its crest factor
        // is too low, on the Mac too): a manual gate, as the e2e's settings do.
        await talker.On(e => e.SetCapture(new CaptureConfig(Auto: false)));
        await listener.Join(live.Address, pin);
        var connected = await talker.Join(live.Address, pin);

        // The listener's talking edge for the talker: decoded audio arrived.
        var talking = await listener.WaitFor<EngineEvent.Talking>(t => t.Session == connected.Session && t.On, 30_000);
        Assert.Equal(Neo.Core.VoiceContext.Normal, talking.Context);
        Assert.True((await talker.On(e => e.Audio.TransmitStats)).FramesEncoded > 0);
        // A second and a half of it, then stop (closing the recording).
        await Task.Delay(1500);
        var port = await listener.On(_ => listener.Stack.Port.Stats);
        Assert.True(port.Received > 0, $"listener's port received {port.Received}");
        await listener.On(e => e.Disconnect());
        await talker.On(e => e.Disconnect());

        var (rate, samples) = WavWriter.Read(wav);
        Assert.Equal(48_000, rate);
        // The loudest half second of what the listener played.
        var window = rate / 2;
        var best = 0;
        var bestRms = 0.0;
        for (var i = 0; i + window <= samples.Length; i += rate / 20)
        {
            var rms = Rms(samples.AsSpan(i, window));
            if (rms > bestRms)
            {
                bestRms = rms;
                best = i;
            }
        }
        Assert.True(bestRms > 0.01, $"the listener played nothing (peak rms {bestRms:F4})");
        var purity = Goertzel.WindowedPurity(samples.AsSpan(best, window), hz, rate);
        Assert.True(purity > 0.8, $"the listener did not play the {hz} Hz tone (purity {purity:F2}, rms {bestRms:F3})");
        File.Delete(wav);
    }

    [ServerFact]
    public async Task AfterAServerRestartRestoreBringsTheSessionBack()
    {
        var pin = await Pin();
        var app = await Client("restore");
        var first = await app.Join(live.Address, pin);
        var side = SideId(await app.World());
        var moved = await app.OnAsync(e => e.SendAsync(new ClientCommand.UserState(new UserStateChange(Channel: side))));
        Assert.True(moved.IsSuccess, moved.ToString());
        await app.On(e => e.SetTransmit(new TransmitState(SelfMute: true)));
        await app.WaitForWorld(w => w.SelfUser is { SelfMute: true } me && me.Channel == side, "in Side and self-muted");

        await live.Server.RestartAsync();

        await app.WaitFor<EngineEvent.Status>(s => s.Value is ConnectionStatus.Reconnecting, 30_000);
        var back = await app.WaitConnected(60_000);
        // Restore: the same channel and the self-mute, as the server now says.
        var w = await app.WaitForWorld(w => w.SelfUser is { SelfMute: true } me && me.Channel == side, "Side and the self-mute restored", 30_000);
        Assert.Equal(back.Session, w.Session);
        Assert.True(await app.On(e => e.Audio is AudioBridge b && b.Controller.Transmit.Muted));
        Assert.DoesNotContain(app.Events, e => e is EngineEvent.RestoreFailed);
        _ = first;
    }

    /// <summary>The server's certificate pin, learnt once through TOFU.</summary>
    private async Task<string> Pin()
    {
        var c = await Client("tofu");
        await c.On(e => e.Connect(new ConnectOptions(live.Address, c.Name)));
        var ask = await c.WaitFor<EngineEvent.UntrustedCert>();
        return ask.Cert.Fingerprint;
    }

    private static double Rms(ReadOnlySpan<float> x)
    {
        var s = 0.0;
        foreach (var v in x) s += (double)v * v;
        return Math.Sqrt(s / Math.Max(1, x.Length));
    }
}
