// A port of macos/Tests/NeoKitTests/LiveEngineTests.swift (the "LiveEngine"
// suite; its "VoiceTargets" suite is in VoiceTargetsTests.cs) and of the
// "Admin token" suite of IdentityInfoTests.swift. A scripted INeoCore records
// what LiveEngine asks of it; the test plays libneo's side by calling
// engine.Handle with events. Each test runs on a SerialContext (the Mac's
// main actor) with a manual clock, so request timeouts are deterministic.

using System.Numerics;
using System.Threading.Channels;
using Google.Protobuf;
using Neo.Core;
using Neo.Native;
using Ln = Libneo.V1;
using Pb = Neo.V1;

namespace Neo.Core.Tests;

/// <summary>A scripted protocol core (Swift's FakeCore).</summary>
internal sealed class FakeCore : INeoCore
{
    private readonly System.Threading.Channels.Channel<LibNeoEvent> _events = System.Threading.Channels.Channel.CreateUnbounded<LibNeoEvent>();
    private readonly Lock _lock = new();
    private long _nextReq;

    public ChannelReader<LibNeoEvent> Events => _events.Reader;

    /// <summary>Deliver an event through the channel, as libneo's callback does.</summary>
    public void Push(LibNeoEvent e) => _events.Writer.TryWrite(e);
    public List<Ln.ConnectOptions> Connects { get; } = [];
    public List<(long Req, Pb.ClientMessage Msg)> Sent { get; } = [];
    public int Disconnects { get; private set; }
    public bool Closed { get; private set; }
    public LibNeoException? SendError { get; set; }
    public ICoreVoiceReceiver? VoiceReceiver { get; private set; }
    public List<byte[]> BlobGets { get; } = [];

    public void Connect(Ln.ConnectOptions options)
    {
        lock (_lock) Connects.Add(options);
    }

    public void Disconnect()
    {
        lock (_lock) Disconnects++;
    }

    public void RetryNow() { }

    public long Send(Pb.ClientMessage message)
    {
        lock (_lock)
        {
            if (SendError is { } e) throw e;
            _nextReq++;
            Sent.Add((_nextReq, message));
            return _nextReq;
        }
    }

    public int SendVoice(byte target, ushort seq, byte flags, Vector3? pos, ReadOnlySpan<byte> opus) => 0;
    public void SetVoiceReceiver(ICoreVoiceReceiver? receiver) => VoiceReceiver = receiver;

    public long BlobGet(ReadOnlySpan<byte> hash)
    {
        BlobGets.Add(hash.ToArray());
        return 1;
    }

    public long BlobPut(Ln.BlobPut put, ReadOnlySpan<byte> bytes) => 2;
    public void BlobCancel(long id) { }

    // camera (CameraCoreTests)
    public bool CameraEnabled { get; set; }
    public List<Ln.CameraStartOptions> CameraStarts { get; } = [];
    public List<Ln.CameraStartOptions> CameraReplaces { get; } = [];
    public List<Ln.CameraQuality> CameraQualities { get; } = [];
    public List<Ln.CameraWatchSet> CameraWatches { get; } = [];
    public int CameraStops { get; private set; }
    public LibNeoException? CameraError { get; set; }

    public void CameraStart(Ln.CameraStartOptions options)
    {
        if (CameraError is { } e) throw e;
        CameraStarts.Add(options);
    }

    public void CameraReplace(Ln.CameraStartOptions options) => CameraReplaces.Add(options);
    public void CameraSetQuality(Ln.CameraQuality quality) => CameraQualities.Add(quality);
    public void CameraStop() => CameraStops++;

    public void CameraWatch(Ln.CameraWatchSet set)
    {
        if (CameraError is { } e) throw e;
        CameraWatches.Add(set);
    }

    public void Close()
    {
        Closed = true;
        _events.Writer.TryComplete();
    }

    public void Dispose() => Close();
}

/// <summary>Everything one test needs, built on the serial context.</summary>
internal sealed class LiveRig
{
    public readonly FakeCore Core = new();
    public readonly SilentAudio Audio = new();
    public readonly ManualScheduler Clock = new(1_000_000);
    public readonly LiveEngine Engine;
    public readonly List<EngineEvent> Events = [];

    public LiveRig(ILiveCamera? camera = null)
    {
        Engine = new LiveEngine(Core, Audio, IdentityStore.LoadOrCreate(new MemoryKeyStorage()),
            new LiveEngineOptions { Scheduler = Clock, RequestTimeoutMs = 200, Camera = camera });
        Engine.Subscribe(Events.Add);
    }

    public IEnumerable<ConnectionStatus> Statuses => Events.OfType<EngineEvent.Status>().Select(s => s.Value);

    public void Status(Ln.Phase phase, Action<Ln.Status>? edit = null)
    {
        var s = new Ln.Status { Phase = phase, Attempt = 1 };
        edit?.Invoke(s);
        Engine.Handle(new LibNeoEvent.StatusEvent(s));
    }

    public void Message(Action<Pb.ServerMessage> edit, uint req = 0)
    {
        var m = new Pb.ServerMessage { Req = req };
        edit(m);
        Engine.Handle(new LibNeoEvent.ServerMessageEvent(m.ToByteArray()));
    }

    public static Pb.UserState User(uint session, string name, uint channel = 0, Action<Pb.UserState>? edit = null)
    {
        var u = new Pb.UserState { Session = session, Name = name, ChannelId = channel, Fingerprint = new string((char)('0' + session % 10), 64) };
        edit?.Invoke(u);
        return u;
    }

    public static Pb.ChannelState Channel(uint id, string name, uint parent = 0)
    {
        var c = new Pb.ChannelState { ChannelId = id, Name = name };
        if (id != 0) c.Parent = parent;
        return c;
    }

    /// <summary>A whole connection: CONNECTING ... snapshot ... CONNECTED as session.</summary>
    public void ConnectAndSync(uint session = 7, Pb.UserState[]? users = null, Pb.ChannelState[]? channels = null, Pb.ServerConfig? config = null)
    {
        Status(Ln.Phase.Connecting);
        Status(Ln.Phase.Handshaking, s => s.Transport = Pb.SessionTransport.Quic);
        Message(m => m.ServerHello = new Pb.ServerHello());
        Status(Ln.Phase.Syncing);
        Message(m => m.ServerConfig = config ?? new Pb.ServerConfig { MaxBandwidth = 72000 });
        foreach (var c in channels ?? [Channel(0, "Root"), Channel(1, "Lobby"), Channel(2, "Side")]) Message(m => m.ChannelState = c);
        foreach (var u in users ?? [User(session, "Win"), User(3, "Web")]) Message(m => m.UserState = u);
        Message(m => m.ServerSync = new Pb.ServerSync { Session = session, WelcomeText = "hi" });
        Status(Ln.Phase.Connected, s =>
        {
            s.Session = session;
            s.Transport = Pb.SessionTransport.Quic;
        });
    }

    /// <summary>Run body on a fresh serial context with a fresh rig.</summary>
    public static async Task Run(Func<LiveRig, Task> body, Func<ILiveCamera>? camera = null)
    {
        using var ctx = new SerialContext("live-engine-test");
        await ctx.Run(() => body(new LiveRig(camera?.Invoke())));
        Assert.Empty(ctx.Errors);
    }

    public static Task Run(Action<LiveRig> body, Func<ILiveCamera>? camera = null) => Run(r =>
    {
        body(r);
        return Task.CompletedTask;
    }, camera);
}

public class LiveEngineTests
{
    private static ConnectOptions Opts(string name = "Win") => new("v", name);

    [Fact]
    public Task StatusPhasesMapToConnectionStatus() => LiveRig.Run(r =>
    {
        r.Engine.Connect(new ConnectOptions("voice.example", "Win", Transport: TransportPath.Relay, PinnedCert: string.Concat(Enumerable.Repeat("ab", 32))));
        var o = r.Core.Connects[^1];
        Assert.True(o.Address == "voice.example" && o.Username == "Win" && o.Transport == Ln.Transport.Relay);
        Assert.True(o.E2Ee && o.AutoReconnect);
        Assert.Equal(Enumerable.Repeat((byte)0xab, 32).ToArray(), Assert.Single(o.PinnedCertSha256).ToByteArray());
        r.ConnectAndSync();
        Assert.Equal<ConnectionStatus>([
            new ConnectionStatus.FetchingInfo(1), new ConnectionStatus.Connecting(1), new ConnectionStatus.Authenticating(1),
            new ConnectionStatus.Syncing(1), new ConnectionStatus.Connected(7),
        ], r.Statuses.ToList());
        Assert.Equal(new ConnectionStatus.Connected(7), r.Engine.Status);
        Assert.True(r.Audio.Started);
        // The sync event came out of the assembled snapshot, before CONNECTED.
        var syncs = r.Events.OfType<EngineEvent.Server>().Select(e => e.Event).OfType<ServerEvent.Sync>().ToList();
        Assert.Single(syncs);
        Assert.Equal(2, syncs[0].Snapshot.Users.Count);
        Assert.Equal(3, syncs[0].Snapshot.Channels.Count);
    });

    [Fact]
    public Task ReconnectingCarriesTheBackoffAndTheError() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        r.Status(Ln.Phase.Reconnecting, s =>
        {
            s.Attempt = 2;
            s.RetryInMs = 1500;
            s.CloseCode = 205;
            s.Error = "server shutting down";
        });
        var st = Assert.IsType<ConnectionStatus.Reconnecting>(r.Engine.Status);
        Assert.Equal(2, st.Attempt);
        Assert.Equal(1_001_500, st.RetryAt);
        Assert.Equal(ErrorCode.Closed, st.LastError.Code);
        Assert.True(st.LastError.Retriable);
    });

    [Fact]
    public Task FatalFailuresGoBackToTheJoinScreenWithTheField() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.Status(Ln.Phase.Failed, s =>
        {
            s.CloseCode = 104;
            s.ErrorCode = "name-taken";
            s.Fatal = true;
        });
        Assert.Equal(new ConnectionStatus.Idle(new ClientError(ErrorCode.NameTaken, "That name is already in use.", false, ClientErrorField.Name)),
            r.Engine.Status);
        Assert.False(r.Audio.Started);

        var e = LiveEngine.ClientErrorOf(new Ln.Status { ErrorCode = "wrong-password", Error = "bad password", Fatal = true });
        Assert.True(e.Code == ErrorCode.WrongPassword && e.Field == ClientErrorField.Password && !e.Retriable);
        var banned = LiveEngine.ClientErrorOf(new Ln.Status { CloseCode = 106, BanExpiresUnix = 2000, Fatal = true });
        Assert.Equal(ErrorCode.Banned, banned.Code);
        Assert.Equal(2_000_000, banned.BanExpires);
    });

    [Fact]
    public Task AnUntrustedCertificateAsksThenAPinMismatchSaysChanged() => LiveRig.Run(r =>
    {
        r.Engine.Connect(new ConnectOptions("voice.example", "Win"));
        r.Status(Ln.Phase.Failed, s =>
        {
            s.ErrorCode = "untrusted-cert";
            s.Fatal = true;
            s.UntrustedCert = new Ln.UntrustedCert { Sha256 = ByteString.CopyFrom(Enumerable.Repeat((byte)0x5e, 32).ToArray()) };
        });
        var asks = r.Events.OfType<EngineEvent.UntrustedCert>().Select(u => u.Cert).ToList();
        Assert.Equal([new UntrustedCert("voice.example", TrustPolicy.Display(Enumerable.Repeat((byte)0x5e, 32).ToArray()))], asks);
        var idle = Assert.IsType<ConnectionStatus.Idle>(r.Engine.Status);
        Assert.NotNull(idle.Error);
        Assert.Equal(ErrorCode.CertUntrusted, idle.Error.Code);
        Assert.Equal(ClientErrorField.Address, idle.Error.JoinField);

        r.Events.Clear();
        var pinned = string.Concat(Enumerable.Repeat("11", 32));
        r.Engine.Connect(new ConnectOptions("voice.example", "Win", PinnedCert: pinned));
        r.Status(Ln.Phase.Failed, s =>
        {
            s.ErrorCode = "untrusted-cert";
            s.Fatal = true;
            s.UntrustedCert = new Ln.UntrustedCert { Sha256 = ByteString.CopyFrom(Enumerable.Repeat((byte)0x22, 32).ToArray()), PinMismatch = true };
        });
        var changed = r.Events.OfType<EngineEvent.UntrustedCert>().Select(u => u.Cert).First();
        Assert.Equal(TrustPolicy.Display(pinned), changed.ChangedFrom);
    });

    [Fact]
    public Task RepliesAreMatchedByReqAndNotEmitted() => LiveRig.Run(async r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        var before = r.Events.Count;
        var pending = r.Engine.SendAsync(new ClientCommand.PermissionQuery(1));
        var (req, msg) = r.Core.Sent[^1];
        Assert.Equal(1u, msg.PermissionQuery.ChannelId);
        // A delta with req 0 in between is an event, not the reply.
        r.Message(m => m.UserState = LiveRig.User(3, "Web", channel: 1));
        r.Message(m => m.Permission = new Pb.PermissionInfo { ChannelId = 1, Permissions = 0x2 }, req: (uint)req);
        Assert.Equal(CommandResult.Ok(new CommandReply.Permission(1, 0x2)), await pending);
        var after = r.Events.Skip(before).OfType<EngineEvent.Server>().ToList();
        Assert.Single(after); // only the userState delta
    });

    [Fact]
    public Task ARefusedRequestFailsWithTheServersCode() => LiveRig.Run(async r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        var pending = r.Engine.SendAsync(new ClientCommand.UserState(new UserStateChange(Channel: 2)));
        var req = r.Core.Sent[^1].Req;
        r.Message(m => m.Result = new Pb.Result { Code = Pb.Code.PermissionDenied, Permission = 0x4, ChannelId = 2 }, req: (uint)req);
        var f = Assert.IsType<CommandResult.Failure>(await pending);
        Assert.True(f.Error.Code == ResultCode.PermissionDenied && f.Error.Permission == 0x4 && f.Error.Channel == 2);
    });

    [Fact]
    public Task RequestsFailWhenNotConnectedOrOnTimeoutOrOnLoss() => LiveRig.Run(async r =>
    {
        Assert.Equal(CommandResult.Fail(new CommandError(ResultCode.Disconnected, "Not connected.")),
            await r.Engine.SendAsync(new ClientCommand.BanListGet()));
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        var timedOut = r.Engine.SendAsync(new ClientCommand.BanListGet());
        r.Clock.Advance(199);
        Assert.False(timedOut.IsCompleted);
        r.Clock.Advance(1);
        Assert.Equal(ResultCode.Timeout, Assert.IsType<CommandResult.Failure>(await timedOut).Error.Code);
        var lost = r.Engine.SendAsync(new ClientCommand.UserListGet());
        Assert.Equal(2, r.Core.Sent.Count);
        r.Status(Ln.Phase.Reconnecting, s => s.RetryInMs = 500);
        Assert.Equal(ResultCode.Disconnected, Assert.IsType<CommandResult.Failure>(await lost).Error.Code);
        // The settled request's timer is gone.
        Assert.Equal(0, r.Clock.Pending);
    });

    [Fact]
    public Task ABusyCoreIsRateLimitedAndAClosedOneDisconnected() => LiveRig.Run(async r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        r.Core.SendError = new LibNeoException(LibNeo.EWait);
        Assert.Equal(ResultCode.RateLimited, Assert.IsType<CommandResult.Failure>(await r.Engine.SendAsync(new ClientCommand.BanListGet())).Error.Code);
        r.Core.SendError = new LibNeoException(LibNeo.EClosed);
        Assert.Equal(ResultCode.Disconnected, Assert.IsType<CommandResult.Failure>(await r.Engine.SendAsync(new ClientCommand.BanListGet())).Error.Code);
    });

    [Fact]
    public Task SetTransmitSendsTheUserStateAndMutesTheAudio() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        r.Engine.SetTransmit(new TransmitState(SelfMute: true));
        Assert.True(r.Audio.Muted && !r.Audio.Deafened);
        var us = r.Core.Sent[^1].Msg.UserState;
        Assert.True(us.HasSelfMute && us.SelfMute && !us.HasSelfDeaf);
        r.Engine.SetTransmit(new TransmitState(Target: 3));
        Assert.Equal(3u, r.Audio.Target);
        r.Engine.SetTransmit(new TransmitState(SelfMute: true, SelfDeaf: true));
        Assert.True(r.Audio.Deafened);
    });

    [Fact]
    public Task TheAudioSideFollowsTheRoster() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync(users: [LiveRig.User(7, "Win"), LiveRig.User(3, "Web", edit: u => u.PrioritySpeaker = true)]);
        Assert.Equal(7u, r.Audio.SelfSession);
        Assert.Equal([3u], r.Audio.Bound.Keys.Order());
        Assert.Equal([3u], r.Audio.Priority);
        Assert.Equal(Bitrate.ForServer(72000), r.Audio.Bitrate);
        r.Message(m => m.UserState = LiveRig.User(9, "Other"));
        Assert.Equal(new string('9', 64), r.Audio.Bound[9]);
        r.Message(m => m.UserRemoved = new Pb.UserRemoved { Session = 3 });
        Assert.False(r.Audio.Bound.ContainsKey(3));
        Assert.Empty(r.Audio.Priority);
        // Server mute on yourself silences the transmitter.
        r.Message(m => m.UserState = new Pb.UserState { Session = 7, Mute = true });
        Assert.True(r.Audio.Muted);
    });

    [Fact]
    public Task YourOwnTalkingIsNotForwardedFromTheAudioSide() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        r.Audio.OnEvent!(new EngineEvent.Talking(7, true, VoiceContext.Normal));
        r.Audio.OnEvent!(new EngineEvent.Talking(3, true, VoiceContext.Normal));
        Assert.Equal([3u], r.Events.OfType<EngineEvent.Talking>().Select(t => t.Session));
    });

    [Fact]
    public Task AfterAReconnectYourStateIsRestored() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        // What you did in the first session, as the server echoed it.
        r.Message(m => m.UserState = new Pb.UserState { Session = 7, SelfMute = true });
        r.Message(m => m.UserState = new Pb.UserState { Session = 7, ChannelId = 2 });
        r.Message(m => m.UserState = new Pb.UserState { Session = 7, ListeningAdd = { 1 } });
        r.Message(m => m.UserState = new Pb.UserState { Session = 7, Comment = "brb" });
        Assert.True(r.Engine.Wants.SelfMute && r.Engine.Wants.LastChannel == 2);
        Assert.Equal([1u], r.Engine.Wants.Listening.Keys.Order());
        r.Status(Ln.Phase.Reconnecting, s => s.RetryInMs = 500);
        var sentBefore = r.Core.Sent.Count;
        // A new session: new id, the server forgot all of it.
        r.ConnectAndSync(session: 11, users: [LiveRig.User(11, "Win"), LiveRig.User(3, "Web")]);
        var restored = r.Core.Sent.Skip(sentBefore).Select(s => s.Msg.UserState).ToList();
        Assert.Equal(4, restored.Count);
        Assert.Contains(restored, u => u.HasSelfMute && u.SelfMute && u.HasSelfDeaf && !u.SelfDeaf);
        Assert.Contains(restored, u => u.ListeningAdd.SequenceEqual([1u]));
        Assert.Contains(restored, u => u.HasChannelId && u.ChannelId == 2);
        Assert.Contains(restored, u => u.HasComment && u.Comment == "brb");
        Assert.Equal(11u, r.Audio.SelfSession);
    });

    [Fact]
    public Task ARefusedRestoreIsReportedAndARefusedSelfStateAdoptsTheServers() => LiveRig.Run(async r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        r.Engine.SetTransmit(new TransmitState(SelfMute: true));
        r.Message(m => m.UserState = new Pb.UserState { Session = 7, SelfMute = true });
        r.Status(Ln.Phase.Reconnecting, s => s.RetryInMs = 500);
        var sentBefore = r.Core.Sent.Count;
        r.ConnectAndSync(session: 12, users: [LiveRig.User(12, "Win"), LiveRig.User(3, "Web")]);
        var (req, msg) = r.Core.Sent[sentBefore];
        Assert.True(msg.UserState.SelfMute);
        r.Message(m => m.Result = new Pb.Result { Code = Pb.Code.PermissionDenied }, req: (uint)req);
        // Let the restore step's continuation run.
        for (var i = 0; i < 20 && !r.Events.OfType<EngineEvent.RestoreFailed>().Any(); i++) await Task.Yield();
        var failed = Assert.Single(r.Events.OfType<EngineEvent.RestoreFailed>());
        Assert.Equal("Restoring your mute/deafen state", failed.What);
        Assert.False(r.Engine.Wants.SelfMute);
        Assert.False(r.Audio.Muted);
    });

    [Fact]
    public Task RestorePlanSkipsWhatTheSnapshotAlreadyHasAndRenamedChannels() => LiveRig.Run(r =>
    {
        var w = new RestoreWants
        {
            SelfMute = true,
            Listening = new Dictionary<uint, ChannelKey> { [1] = new("Lobby", 0), [2] = new("Gone", 0) },
            LastChannel = 1,
        };
        var snap = new SyncSnapshot(5, "", 0, new ServerConfig(),
            new[] { new Channel(0, null, "Root"), new Channel(1, 0, "Lobby"), new Channel(2, 0, "Renamed") },
            new[] { new User(5, "Win", 1, SelfMute: true) }, 1);
        var steps = Restore.Plan(w, snap);
        Assert.Equal([RestoreKind.Listening], steps.Select(s => s.Kind));
        Assert.Equal(new ClientCommand.UserState(new UserStateChange(ListeningAdd: new uint[] { 1 })), steps[0].Command);
    });

    [Fact]
    public Task StatsCarryTheCoresCounters() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        r.Engine.Handle(new LibNeoEvent.StatsEvent(new Ln.Stats
        {
            Transport = Pb.SessionTransport.Relay, RttMs = 12, ControlRttMs = 15, VoiceSent = 100, VoiceReceived = 90,
        }));
        var stats = r.Events.OfType<EngineEvent.Stats>().Last().Value;
        Assert.True(stats.Transport == TransportPath.Relay && stats.VoiceRttMs == 12 && stats.RttMs == 15);
        Assert.True(stats.DatagramsSent == 100 && stats.DatagramsRecv == 90 && stats.E2eePeersVerified == 1);
    });

    [Fact]
    public Task BlobsSettleByIdAndFailOnLoss() => LiveRig.Run(async r =>
    {
        Assert.IsType<BlobResult.Fail>(await r.Engine.FetchBlobAsync(ByteString.CopyFrom(new byte[32])));
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        var hash = ByteString.CopyFrom(Enumerable.Repeat((byte)7, 32).ToArray());
        var fetch = r.Engine.FetchBlobAsync(hash);
        Assert.Equal(hash.ToByteArray(), r.Core.BlobGets[^1]);
        r.Engine.Handle(new LibNeoEvent.BlobEvent(new Ln.BlobEvent { Id = 1, Hash = hash, Done = new Ln.BlobDone { Data = ByteString.CopyFromUtf8("png") } }));
        Assert.Equal("png", Assert.IsType<BlobResult.Ok>(await fetch).Value.ToStringUtf8());
        // A put's done carries no data: the result is the stored hash.
        var put = r.Engine.PutBlobAsync(new Ln.BlobPut { Purpose = Pb.BlobPurpose.Avatar }, ByteString.CopyFromUtf8("x"));
        r.Engine.Handle(new LibNeoEvent.BlobEvent(new Ln.BlobEvent { Id = 2, Hash = hash, Done = new Ln.BlobDone() }));
        Assert.Equal(hash, Assert.IsType<BlobResult.Ok>(await put).Value);
        var refused = r.Engine.FetchBlobAsync(hash);
        r.Engine.Handle(new LibNeoEvent.BlobEvent(new Ln.BlobEvent { Id = 1, Error = new Ln.BlobError { Code = Pb.Code.NotFound, Message = "gone" } }));
        Assert.Equal(new CommandError(ResultCode.NotFound, "gone"), Assert.IsType<BlobResult.Fail>(await refused).Error);
        var lost = r.Engine.FetchBlobAsync(hash);
        r.Status(Ln.Phase.Reconnecting, s => s.RetryInMs = 500);
        Assert.Equal(ResultCode.Disconnected, Assert.IsType<BlobResult.Fail>(await lost).Error.Code);
    });

    [Fact]
    public Task DisconnectGoesIdleAndALateCoreIdleIsIgnored() => LiveRig.Run(r =>
    {
        r.Engine.Connect(Opts());
        r.ConnectAndSync();
        r.Engine.Disconnect();
        Assert.Equal(new ConnectionStatus.Idle(), r.Engine.Status);
        Assert.Equal(1, r.Core.Disconnects);
        Assert.False(r.Audio.Started);
        r.Engine.Connect(Opts());
        r.Status(Ln.Phase.Idle);
        Assert.Equal(new ConnectionStatus.FetchingInfo(1), r.Engine.Status);
        r.Engine.Dispose();
        Assert.True(r.Core.Closed);
    });

    [Fact]
    public Task EventsFromTheCoresChannelArriveOnTheEnginesContext() => LiveRig.Run(async r =>
    {
        var ctx = SynchronizationContext.Current;
        var seen = new TaskCompletionSource<bool>();
        r.Engine.Subscribe(e =>
        {
            if (e is EngineEvent.Status { Value: ConnectionStatus.Connecting }) seen.TrySetResult(SynchronizationContext.Current == ctx);
        });
        r.Engine.Connect(Opts());
        // Written from another thread, as libneo's callbacks do.
        await Task.Run(() => r.Core.Push(new LibNeoEvent.StatusEvent(new Ln.Status { Phase = Ln.Phase.Connecting, Attempt = 1 })));
        Assert.True(await seen.Task.WaitAsync(TimeSpan.FromSeconds(10)));
    });
}

public class AdminTokenTests
{
    [Fact]
    public void ReachesLibneo()
    {
        var o = LiveEngine.CoreOptions(new ConnectOptions(" h:1 ", "boss", AdminToken: "tok", LinkCode: null));
        Assert.Equal("tok", o.AdminToken);
        Assert.Equal("", o.LinkCode);
        Assert.Equal("h:1", o.Address);
        Assert.Equal("", LiveEngine.CoreOptions(new ConnectOptions("h", "x")).AdminToken);
    }
}
