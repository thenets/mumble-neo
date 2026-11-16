// A port of macos/Tests/NeoKitTests/ReducerTests.swift.

using Google.Protobuf;
using Neo.Core;
using static Neo.Core.Tests.H;

namespace Neo.Core.Tests;

public class ReducerSnapshotTests
{
    private static readonly AppAction Reconnecting = new AppAction.Status(
        new ConnectionStatus.Reconnecting(1, 0, new ClientError(ErrorCode.Closed, "x", true)));

    [Fact]
    public void ReplacesTheWorld()
    {
        var s = Synced();
        Assert.True(s.Synced);
        Assert.Equal(1u, s.Session);
        Assert.Equal("Zed", s.Users.Get(1u)?.Name);
        Assert.Equal(6, s.Channels.Count);
        Assert.Equal(Perm.All, s.Permissions.Get(Channel.RootId));
        Assert.Equal(10ul, s.Version);
        Assert.Equal(["Hi"], s.Chat.Select(l => l.Text));
    }

    [Fact]
    public void SecondSnapshotReplacesEverythingAndLogsReconnected()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(99, Name: "Ghost", Channel: 1), 0, 11)));
        s = Reducer.Reduce(s, Reconnecting);
        Assert.NotNull(s.Users.Get(99u)); // the stale world stays under the banner
        s = Synced(s);
        Assert.Null(s.Users.Get(99u));
        Assert.Equal(10ul, s.Version);
        Assert.Equal("Reconnected.", s.Chat[^1].Text);
        Assert.Single(s.Chat, l => l.Text == "Hi");
    }

    [Fact]
    public void WelcomeOpensTheChatOncePerJoin()
    {
        var s = Synced(welcome: "**Hello** there");
        Assert.Single(s.Chat);
        Assert.True(s.Chat[0].Scope == ChatScope.System && s.Chat[0].From == "server" && s.Chat[0].Welcome);
        Assert.Empty(Synced(welcome: "  ").Chat);
    }

    [Fact]
    public void ReconnectRepeatsTheWelcomeOnlyWhenChanged()
    {
        var s = Synced(welcome: "Hi");
        s = Synced(Reducer.Reduce(s, Reconnecting), welcome: "Hi");
        Assert.Single(s.Chat, l => l.Welcome);
        s = Synced(Reducer.Reduce(s, Reconnecting), welcome: "New rules");
        Assert.Equal(["Hi", "Reconnected.", "Reconnected.", "New rules"], s.Chat.Select(l => l.Text));
        Assert.True(s.Chat[3].Welcome);
        s = Reducer.Reduce(s, new AppAction.Status(new ConnectionStatus.Idle()));
        s = Synced(s, welcome: "New rules");
        Assert.Equal(["New rules"], s.Chat.Select(l => l.Text));
    }

    [Fact]
    public void IdleClearsTheWorldAndKeepsTheError()
    {
        var s = Synced();
        s = Reducer.Reduce(s, new AppAction.Status(new ConnectionStatus.Idle(
            new ClientError(ErrorCode.Kicked, "You were kicked.", false))));
        Assert.False(s.Synced);
        Assert.True(s.Users.IsEmpty);
        Assert.Equal(ErrorCode.Kicked, s.JoinError?.Code);
        s = Reducer.Reduce(s, new AppAction.Connecting());
        Assert.Null(s.JoinError);
    }
}

public class ReducerDeltaTests
{
    [Fact]
    public void UpsertsUsersMergingOnlyPresentFields()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(2, Channel: 4, SelfMute: true), 2, 11)));
        var alice = s.Users[2];
        Assert.Equal(4u, alice.Channel);
        Assert.True(alice.SelfMute);
        Assert.Equal("Alice", alice.Name);
        Assert.Equal("Usually around in the evening.", alice.Comment);
    }

    [Fact]
    public void AddsAJoiningUserAndLogsIt()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(7, Name: "Eve", Channel: 1), 0, 11)));
        Assert.Equal("Eve", s.Users.Get(7u)?.Name);
        Assert.False(s.Users[7].Mute);
        Assert.Empty(s.Users[7].Listening);
        Assert.Equal("Eve connected.", s.Chat[^1].Text);
    }

    [Fact]
    public void ListeningAddRemoveAndEmptyAvatarHash()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(
            new UserDelta(1, AvatarHash: ByteString.CopyFrom(1), ListeningAdd: (ValueList<uint>)[2, 4]), 1, 11)));
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(
            new UserDelta(1, AvatarHash: ByteString.Empty, ListeningRemove: (ValueList<uint>)[2]), 1, 12)));
        Assert.Equal([4u], s.Users[1].Listening);
        Assert.Null(s.Users[1].AvatarHash);
    }

    [Fact]
    public void UserIdZeroIsUnregistered()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(7, UserId: 0, Name: "Guest", Channel: 1), 0, 11)));
        Assert.Null(s.Users[7].UserId);
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(7, UserId: 12), 0, 12)));
        Assert.Equal(12u, s.Users[7].UserId);
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(7, UserId: 0), 0, 13)));
        Assert.Null(s.Users[7].UserId);
    }

    [Fact]
    public void RemovesUsersAndLogsKicksWithTheActor()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserRemoved(3, RemoveReason.Kicked, 2, "spam", 11)));
        Assert.Null(s.Users.Get(3u));
        Assert.Equal("Bob was kicked by Alice: spam.", s.Chat[^1].Text);
    }

    [Fact]
    public void IgnoresStaleOrDuplicateDeltas()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(2, Channel: 4), 2, 11)));
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(2, Channel: 2), 2, 11)));
        s = Reducer.Reduce(s, Ev(new ServerEvent.UserState(new UserDelta(2, Channel: 3), 2, 5)));
        Assert.Equal(4u, s.Users[2].Channel);
    }

    [Fact]
    public void UpsertsChannelsAndKeepsLinksSymmetric()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.ChannelState(new ChannelDelta(1, LinksAdd: (ValueList<uint>)[5]), 1, 11)));
        Assert.Equal([5u], s.Channels[1].Links);
        Assert.Equal([1u], s.Channels[5].Links);
        s = Reducer.Reduce(s, Ev(new ServerEvent.ChannelState(new ChannelDelta(5, LinksRemove: (ValueList<uint>)[1]), 1, 12)));
        Assert.Empty(s.Channels[1].Links);
        Assert.Empty(s.Channels[5].Links);
    }

    [Fact]
    public void CreatesAChannelAndRenamesIt()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.ChannelState(new ChannelDelta(50, Parent: 2, Name: "New"), 1, 11)));
        Assert.Equal(2u, s.Channels[50].Parent);
        Assert.Equal("New", s.Channels[50].Name);
        Assert.Empty(s.Channels[50].Links);
        Assert.True(s.Channels[50].CanEnter);
        s = Reducer.Reduce(s, Ev(new ServerEvent.ChannelState(new ChannelDelta(50, Name: "Renamed"), 1, 12)));
        Assert.Equal(2u, s.Channels[50].Parent);
        Assert.Equal("Renamed", s.Channels[50].Name);
    }

    [Fact]
    public void RemovingAChannelRemovesItsSubtreeLinksAndPermissions()
    {
        var s = Synced();
        s = Reducer.Reduce(s, new AppAction.Permission(3, 1));
        s = Reducer.Reduce(s, Ev(new ServerEvent.ChannelRemoved(2, 1, 11)));
        Assert.Null(s.Channels.Get(2u));
        Assert.Null(s.Channels.Get(3u)); // AFK was under Gaming
        Assert.Empty(s.Channels[4].Links);
        Assert.Null(s.Permissions.Get(3u));
    }

    [Fact]
    public void FlushDropsEveryCachedMaskThenRecordsTheOneItCarries()
    {
        var s = Synced();
        var epoch = s.PermEpoch;
        s = Reducer.Reduce(s, new AppAction.Permission(2, 0xf));
        s = Reducer.Reduce(s, Ev(new ServerEvent.Permission(4, 0x3 | Perm.Cached, true)));
        Assert.Null(s.Permissions.Get(2u));
        Assert.Null(s.Permissions.Get(Channel.RootId));
        Assert.Equal(0x3u, s.Permissions.Get(4u));
        Assert.Equal(epoch + 1, s.PermEpoch);
    }

    [Fact]
    public void FlushCarryingTheRootMaskReplacesRoot()
    {
        var s = Synced();
        s = Reducer.Reduce(s, new AppAction.Permission(2, 0xf));
        s = Reducer.Reduce(s, Ev(new ServerEvent.Permission(Channel.RootId, Perm.Kick | Perm.Cached, true)));
        Assert.Equal(Perm.Kick, s.Permissions.Get(Channel.RootId));
        Assert.Null(s.Permissions.Get(2u));
    }

    [Fact]
    public void BareFlushLeavesRootUnknownNotZero()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.Permission(Channel.RootId, 0, true)));
        Assert.Null(s.Permissions.Get(Channel.RootId));
    }

    [Fact]
    public void StripsTheCachedBit()
    {
        var s = Reducer.Reduce(new AppState(), Ev(new ServerEvent.Sync(new SyncSnapshot(
            1, "", Perm.All | Perm.Cached, FakeEngine.Config, FakeEngine.Channels(), FakeEngine.Users("Zed"), 1))));
        Assert.Equal(Perm.All, s.Permissions.Get(Channel.RootId));
        s = Reducer.Reduce(s, Ev(new ServerEvent.Permission(2, 0xf | Perm.Cached, false)));
        Assert.Equal(0xfu, s.Permissions.Get(2u));
        s = Reducer.Reduce(s, new AppAction.Permission(3, 0x3 | Perm.Cached));
        Assert.Equal(0x3u, s.Permissions.Get(3u));
    }

    [Fact]
    public void PermissionSelectorsUseRootForRootOnlyBits()
    {
        var s = Synced();
        s = Reducer.Reduce(s, new AppAction.Permission(2, Perm.Enter));
        Assert.True(Reducer.Can(s, 2, Perm.Enter));
        Assert.False(Reducer.Can(s, 2, Perm.Write));
        Assert.True(Reducer.Can(s, 2, Perm.Kick)); // root-only: from root's mask
        Assert.True(Reducer.Can(s, 3, Perm.Write)); // unknown: root's mask
        var empty = new AppState() with { Permissions = default };
        Assert.True(Reducer.Can(empty, 1, Perm.Speak)); // defaults
        Assert.False(Reducer.Can(empty, 1, Perm.Kick));
    }
}

public class ReducerChatTests
{
    [Fact]
    public void FilesTextByScope()
    {
        var s = Synced();
        s = Reducer.Reduce(s, Ev(new ServerEvent.Text(new TextMessage(2, "hey", Channels: [1]))));
        s = Reducer.Reduce(s, Ev(new ServerEvent.Text(new TextMessage(4, "psst", Sessions: [1]))));
        s = Reducer.Reduce(s, Ev(new ServerEvent.Text(new TextMessage(2, "all", Trees: [0], Attachments: [ByteString.CopyFrom(9)]))));
        var a = s.Chat[1];
        var b = s.Chat[2];
        var c = s.Chat[3];
        Assert.True(a.From == "Alice" && a.Scope == ChatScope.Channel && a.TargetId == 1 && a.Text == "hey");
        Assert.True(b.From == "Carol" && b.Scope == ChatScope.Direct && b.TargetId == 4);
        Assert.True(c.Scope == ChatScope.Tree && c.TargetId == 0);
        Assert.Single(c.Attachments);
    }

    [Fact]
    public void CapsTheLog()
    {
        var s = Synced(welcome: "");
        for (var i = 0; i < AppState.MaxChatLines + 25; i++) s = Reducer.Reduce(s, new AppAction.System($"line {i}"));
        Assert.Equal(AppState.MaxChatLines, s.Chat.Count);
        Assert.Equal("line 25", s.Chat[0].Text);
        Assert.Equal(AppState.MaxChatLines + 25, s.Chat[^1].Id);
    }
}

public class ReducerConfigTests
{
    [Fact]
    public void ResentConfigReplacesConfigAndANewWelcomeOpensInTheChat()
    {
        var s = Synced(welcome: "Hi");
        var config = FakeEngine.Config with { ServerName = "Den", MaxUsers = 3 };
        s = Reducer.Reduce(s, Ev(new ServerEvent.Config(config, "**New** welcome", 2)));
        Assert.Equal(config, s.Config);
        Assert.Equal("**New** welcome", s.WelcomeText);
        Assert.True(s.Chat[^1].Text == "**New** welcome" && s.Chat[^1].Welcome);
        Assert.Equal(10ul, s.Version);
    }

    [Fact]
    public void LeavesTheWelcomeAloneWithoutOne()
    {
        var s = Synced(welcome: "Hi");
        var lines = s.Chat.Count;
        var c = FakeEngine.Config with { TextMessageLength = 10 };
        s = Reducer.Reduce(s, Ev(new ServerEvent.Config(c, null, null)));
        Assert.Equal(10u, s.Config?.TextMessageLength);
        Assert.Equal("Hi", s.WelcomeText);
        s = Reducer.Reduce(s, Ev(new ServerEvent.Config(FakeEngine.Config, "Hi", null)));
        Assert.Equal(lines, s.Chat.Count);
        s = Reducer.Reduce(s, Ev(new ServerEvent.Config(FakeEngine.Config, "", null)));
        Assert.Equal("", s.WelcomeText);
        Assert.Equal(lines, s.Chat.Count);
        s = Synced(s, welcome: "");
        Assert.Single(s.Chat, l => l.Welcome);
    }
}
