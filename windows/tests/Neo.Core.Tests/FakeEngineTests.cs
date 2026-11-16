// A port of macos/Tests/NeoKitTests/FakeEngineTests.swift (FakeEngine, Dialogs
// and Talking suites). Time is a ManualScheduler: no wall-clock waits.

using Neo.Core;
using static Neo.Core.Tests.H;

namespace Neo.Core.Tests;

internal sealed class Connected(FakeEngine engine, ManualScheduler clock, List<EngineEvent> log, EngineSubscription sub)
    : IDisposable
{
    public FakeEngine Engine { get; } = engine;
    public ManualScheduler Clock { get; } = clock;

    /// <summary>Every event so far (the Swift test's log()).</summary>
    public List<EngineEvent> Log { get; } = log;

    public void Dispose() => sub.Dispose();

    public static Connected Fake(FakeEngineOptions? options = null, string name = "Zed")
    {
        var clock = new ManualScheduler();
        var engine = new FakeEngine(options ?? new FakeEngineOptions { Script = false }, clock);
        var log = new List<EngineEvent>();
        var sub = engine.Subscribe(log.Add);
        engine.Connect(new ConnectOptions("fake:1", name));
        clock.Advance(1000);
        return new Connected(engine, clock, log, sub);
    }
}

public class FakeEngineTests
{
    [Fact]
    public void WalksThePhasesThenSyncs()
    {
        using var c = Connected.Fake();
        var phases = c.Log.OfType<EngineEvent.Status>().Select(s => s.Value.Phase.RawValue());
        Assert.Equal(["fetching-info", "connecting", "authenticating", "syncing", "connected"], phases);
        var snap = c.Log.OfType<EngineEvent.Server>().Select(e => e.Event).OfType<ServerEvent.Sync>().First().Snapshot;
        Assert.Contains("Zed", snap.Users.Select(u => u.Name));
        Assert.Equal(6, snap.Channels.Count);
        Assert.Equal(MicState.Open, c.Engine.MicStatus.State);
    }

    [Fact]
    public void RefusesTakenNamesAndFailures()
    {
        using var c = Connected.Fake(name: "alice");
        var idle = Assert.IsType<ConnectionStatus.Idle>(Assert.IsType<EngineEvent.Status>(c.Log[^1]).Value);
        Assert.NotNull(idle.Error);
        Assert.True(idle.Error.Code == ErrorCode.NameTaken && idle.Error.Field == ClientErrorField.Name);
    }

    [Fact]
    public void AppliesCommandsLikeTheServer()
    {
        using var c = Connected.Fake();
        var engine = c.Engine;
        Assert.Equal(
            CommandResult.Fail(new CommandError(ResultCode.PermissionDenied, "permission denied: Enter", Perm.Enter, 5)),
            engine.SendNow(new ClientCommand.UserState(new UserStateChange(Channel: 5))));
        Assert.Equal(CommandResult.Ok(), engine.SendNow(new ClientCommand.UserState(new UserStateChange(Channel: 2))));
        Assert.Equal(2u, engine.SnapshotUsers.First(u => u.Session == 1).Channel);
        var created = Assert.IsType<CommandResult.Success>(engine.SendNow(new ClientCommand.ChannelCreate(2, "New")));
        var id = Assert.IsType<CommandReply.Channel>(created.Reply).Id;
        Assert.Equal(
            CommandResult.Fail(new CommandError(ResultCode.InvalidChannelName, "invalid channel name")),
            engine.SendNow(new ClientCommand.ChannelCreate(2, "bad/name")));
        Assert.Equal(
            CommandResult.Fail(new CommandError(ResultCode.PermissionDenied, "cannot remove that channel")),
            engine.SendNow(new ClientCommand.ChannelRemove(0)));
        Assert.Equal(CommandResult.Ok(), engine.SendNow(new ClientCommand.ChannelRemove(id)));
        Assert.Equal(CommandResult.Ok(), engine.SendNow(new ClientCommand.Kick(3, "spam")));
        Assert.All(engine.SnapshotUsers, u => Assert.NotEqual(3u, u.Session));
        Assert.Equal(CommandResult.Ok(new CommandReply.Session(1)), engine.SendNow(new ClientCommand.Register()));
        Assert.Equal(
            CommandResult.Fail(new CommandError(ResultCode.Conflict, "already registered")),
            engine.SendNow(new ClientCommand.Register()));
        var link = Assert.IsType<CommandResult.Success>(engine.SendNow(new ClientCommand.KeyLinkCreate()));
        Assert.Equal("FAKE-1234-5678", Assert.IsType<CommandReply.KeyLinkCode>(link.Reply).Code.Code);
        Assert.Equal(
            CommandResult.Fail(new CommandError(ResultCode.InvalidArgument, "voice target id must be 1..30")),
            engine.SendNow(new ClientCommand.VoiceTarget(31, [])));
        Assert.Equal(CommandResult.Ok(), engine.SendNow(new ClientCommand.Text("hi", Channels: [2])));
        Assert.Equal(["hi"], engine.SentTexts);
        var permitted = Assert.IsType<CommandResult.Success>(engine.SendNow(new ClientCommand.PermissionQuery(2)));
        var p = Assert.IsType<CommandReply.Permission>(permitted.Reply);
        Assert.True(p.ChannelId == 2 && p.Permissions == Perm.All);
        // The deltas came through as events, with increasing versions.
        var versions = c.Log.OfType<EngineEvent.Server>().Select(e => e.Event switch
        {
            ServerEvent.UserState u => (ulong?)u.Version,
            ServerEvent.ChannelState ch => ch.Version,
            ServerEvent.ChannelRemoved r => r.Version,
            ServerEvent.UserRemoved r => r.Version,
            _ => null,
        }).OfType<ulong>().ToList();
        Assert.NotEmpty(versions);
        Assert.Equal(versions.Order(), versions);
        Assert.Equal(versions.Count, versions.Distinct().Count());
    }

    [Fact]
    public void AclsChangeYourPermissions()
    {
        using var c = Connected.Fake();
        var acl = new AclState(2, false, [], [new AclEntry(Group: "all", Deny: Perm.Speak)]);
        Assert.Equal(CommandResult.Ok(), c.Engine.SendNow(new ClientCommand.AclSet(acl)));
        var reply = Assert.IsType<CommandResult.Success>(c.Engine.SendNow(new ClientCommand.PermissionQuery(2))).Reply;
        Assert.Equal(Perm.Defaults & ~Perm.Speak, Assert.IsType<CommandReply.Permission>(reply).Permissions);
    }

    [Fact]
    public void TransmitTogglesSelfMuteAndDeaf()
    {
        using var c = Connected.Fake();
        c.Engine.SetTransmit(new TransmitState(SelfMute: true, SelfDeaf: true));
        var me = c.Engine.SnapshotUsers.First(u => u.Session == 1);
        Assert.True(me.SelfMute && me.SelfDeaf);
    }

    [Fact]
    public void ReconnectsWithAFreshSnapshot()
    {
        using var c = Connected.Fake();
        c.Engine.SimulateReconnect(3000);
        Assert.Equal(ConnectionPhase.Reconnecting, c.Engine.Status.Phase);
        c.Clock.Advance(3500);
        Assert.Equal(ConnectionPhase.Connected, c.Engine.Status.Phase);
        Assert.Equal(2, c.Log.Count(e => e is EngineEvent.Server { Event: ServerEvent.Sync }));
    }

    [Fact]
    public void TofuStopsUntilThePinComes()
    {
        var clock = new ManualScheduler();
        var engine = new FakeEngine(new FakeEngineOptions { Script = false, RequirePin = FakeEngine.CertFingerprint }, clock);
        UntrustedCert? asked = null;
        using var sub = engine.Subscribe(e =>
        {
            if (e is EngineEvent.UntrustedCert u) asked = u.Cert;
        });
        engine.Connect(new ConnectOptions("fake:1", "Zed"));
        clock.Advance(1000);
        Assert.Equal(FakeEngine.CertFingerprint, asked?.Fingerprint);
        Assert.Equal(
            new ConnectionStatus.Idle(new ClientError(
                ErrorCode.CertUntrusted, "The server's certificate is not trusted.", false, ClientErrorField.Address)),
            engine.Status);
        engine.Connect(new ConnectOptions("fake:1", "Zed", PinnedCert: FakeEngine.CertFingerprint));
        clock.Advance(1000);
        Assert.Equal(ConnectionPhase.Connected, engine.Status.Phase);
    }

    [Fact]
    public void AmbientScriptTalksJoinsAndChats()
    {
        using var c = Connected.Fake(new FakeEngineOptions { Script = true });
        c.Clock.Advance(700 * 22);
        var events = c.Log;
        Assert.Contains(events, e => e is EngineEvent.Talking { Session: 2, On: true });
        Assert.Contains(events, e => e is EngineEvent.Server { Event: ServerEvent.UserState { Delta.Name: "Eve" } });
        Assert.Contains(events, e => e is EngineEvent.Server { Event: ServerEvent.Text { Message.Message: "hey, can you hear me?" } });
        Assert.Contains(events, e => e is EngineEvent.Server { Event: ServerEvent.UserRemoved });
        Assert.Contains(events, e => e is EngineEvent.Level);
    }

    [Fact]
    public async Task NotConnectedCommandsFail()
    {
        using var engine = new FakeEngine(scheduler: new ManualScheduler());
        Assert.Equal(
            CommandResult.Fail(new CommandError(ResultCode.Disconnected, "not connected")),
            await engine.SendAsync(new ClientCommand.BanListGet()));
    }
}

public class DialogTests
{
    [Fact]
    public void OneAtATimeAndPrunedWhenTheirSubjectGoes()
    {
        var d = new DialogState();
        d.Open(new DialogRoute.ServerInfo());
        d.Open(new DialogRoute.UserInfo(3));
        Assert.Equal(new DialogRoute.UserInfo(3), d.Current);
        var s = Synced(welcome: "", version: 1);
        d.Prune(s);
        Assert.Equal(new DialogRoute.UserInfo(3), d.Current);
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserRemoved(3, RemoveReason.Left, 0, "", 2)));
        d.Prune(s);
        Assert.Null(d.Current);
        d.Open(new DialogRoute.Acl(2));
        s = Reducer.Reduce(s, Ev(new ServerEvent.ChannelRemoved(2, 0, 3)));
        d.Prune(s);
        Assert.Null(d.Current);
        d.Open(new DialogRoute.ServerInfo());
        d.Prune(Reducer.Reduce(s, new AppAction.Status(new ConnectionStatus.Idle())));
        Assert.Null(d.Current);
    }

    [Fact]
    public void KindsTitlesAndImplementedSet()
    {
        Assert.Equal("Create Channel", new DialogRoute.ChannelEdit(null, 2).Title);
        Assert.Equal("Edit Channel", new DialogRoute.ChannelEdit(3, null).Title);
        Assert.Equal("kickBan", new DialogRoute.KickBan(1, true).Kind);
        DialogRoute[] implemented =
            [new DialogRoute.ServerInfo(), new DialogRoute.Encryption(), new DialogRoute.ClassicWarning(), new DialogRoute.LocalVolume(2)];
        Assert.All(implemented, r => Assert.True(r.IsImplemented));
        Assert.False(new DialogRoute.Acl(1).IsImplemented);
    }
}

public class TalkingTests
{
    [Fact]
    public void EdgesOnly()
    {
        var t = new TalkingState();
        var a = t.Set(2, true);
        var b = t.Set(2, true);
        var c = t.Set(2, true, VoiceContext.Whisper);
        Assert.True(a && !b && c);
        Assert.Equal(VoiceContext.Whisper, t.Context(2));
        var d = t.Set(2, false);
        var e = t.Set(2, false);
        Assert.True(d && !e);
    }

    // The Swift suite's `mentions` case tests Mentions (State/Mentions.swift):
    // it is MentionTests.MentionsFollowTheWebRule in ChatInboxTests.cs.
}
