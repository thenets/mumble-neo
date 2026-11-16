// A port of macos/Tests/NeoKitTests/MappingTests.swift (Mapping, SyncAssembler and Errors suites).

using Google.Protobuf;
using Neo.Core;
using Pb = Neo.V1;

namespace Neo.Core.Tests;

public class MappingTests
{
    [Fact]
    public void UserDeltaKeepsOnlyPresentFields()
    {
        var u = new Pb.UserState { Session = 4, SelfMute = false, Actor = 2 };
        u.ListeningAdd.Add(3);
        var m = new Pb.ServerMessage { StateVersion = 12, UserState = u };
        var e = Assert.IsType<ServerEvent.UserState>(Mapping.ServerEvent(m));
        var (d, actor, version) = e;
        Assert.True(actor == 2 && version == 12);
        Assert.True(d.Session == 4 && d.SelfMute == false && d.ListeningAdd == (ValueList<uint>)[3]);
        Assert.True(d.Name is null && d.Channel is null && d.Mute is null && d.Bridged is null);
        Assert.False(d.ScreenShare.HasValue); // absent, not "ended"
    }

    [Fact]
    public void ScreenShareZeroMeansEnded()
    {
        var u = new Pb.UserState { Session = 4, ScreenShare = new Pb.ScreenShareInfo() };
        var d = Mapping.UserDelta(u);
        Assert.Equal(Optional.Some<ScreenShareInfo?>(null), d.ScreenShare);
        u.ScreenShare = new Pb.ScreenShareInfo { ShareId = 9, Width = 640, Height = 360, TemporalLayers = 7 };
        var info = Mapping.UserDelta(u).ScreenShare.Value;
        Assert.Equal([new ScreenShareLayer(640, 360, 0)], info?.Layers);
        Assert.Equal(3u, info?.TemporalLayers);
    }

    [Fact]
    public void ChannelFullDefaultsAndRootHasNoParent()
    {
        var c = new Pb.ChannelState { ChannelId = 0, Parent = 5, Name = "Root" };
        Assert.Null(Mapping.ChannelFull(c).Parent);
        var ch = Mapping.ChannelFull(new Pb.ChannelState { ChannelId = 7 });
        Assert.True(ch.Parent == Channel.RootId && ch.CanEnter && !ch.EnterRestricted && ch.Description is null);
    }

    [Fact]
    public void OtherEvents()
    {
        var m = new Pb.ServerMessage
        {
            StateVersion = 4,
            UserRemoved = new Pb.UserRemoved { Session = 3, Reason = Pb.RemoveReason.Kicked, Actor = 2, Message = "spam" },
        };
        Assert.Equal(new ServerEvent.UserRemoved(3, RemoveReason.Kicked, 2, "spam", 4), Mapping.ServerEvent(m));

        var t = new Pb.TextMessage { Actor = 2, Message = "hi" };
        t.ChannelIds.Add(1);
        m.Text = t;
        Assert.Equal(new ServerEvent.Text(new TextMessage(2, "hi", Channels: [1])), Mapping.ServerEvent(m));

        m.Permission = new Pb.PermissionInfo { ChannelId = 2, Permissions = Perm.Enter, Flush = true };
        Assert.Equal(new ServerEvent.Permission(2, Perm.Enter, true), Mapping.ServerEvent(m));

        m.ServerConfig = new Pb.ServerConfig { ServerName = "X", WelcomeText = "", Actor = 2 };
        var (cfg, welcome, actor) = Assert.IsType<ServerEvent.Config>(Mapping.ServerEvent(m));
        Assert.True(cfg.ServerName == "X" && welcome == "" && actor == 2);
        Assert.False(cfg.ScreenShare.Enabled);

        m.Pong = new Pb.Pong();
        Assert.Null(Mapping.ServerEvent(m));
    }

    [Fact]
    public void RemoveReasonsByNumber()
    {
        Assert.Equal(RemoveReason.SlowConsumer, RemoveReasons.FromWire(6));
        Assert.Equal(RemoveReason.Left, RemoveReasons.FromWire(99));
    }

    [Fact]
    public void Addresses()
    {
        Assert.Equal("10.0.0.1", AddressText.Text(ByteString.CopyFrom(10, 0, 0, 1)));
        Assert.Equal("192.168.1.2", AddressText.Text(ByteString.CopyFrom(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 192, 168, 1, 2)));
        var v6 = AddressText.Bytes("2001:db8::1");
        Assert.Equal(16, v6.Length);
        Assert.Equal("2001:db8::1", AddressText.Text(v6));
        Assert.Equal("fe80:0:0:1::1", AddressText.Text(AddressText.Bytes("fe80:0:0:1:0:0:0:1")));
        Assert.True(AddressText.Bytes("300.1.1.1").IsEmpty);
        Assert.True(AddressText.Bytes("nope").IsEmpty);
        Assert.True(AddressText.Bytes("1::2::3").IsEmpty);
        Assert.Null(AddressText.Text(ByteString.CopyFrom(1, 2, 3)));
    }
}

public class SyncAssemblerTests
{
    [Fact]
    public void CollectsTheSnapshotThenMapsEachMessage()
    {
        var a = new SyncAssembler();
        Assert.Empty(a.Feed(new Pb.ServerMessage { ServerConfig = new Pb.ServerConfig { ServerName = "Neo" } }));
        Assert.Empty(a.Feed(new Pb.ServerMessage { ChannelState = new Pb.ChannelState { ChannelId = 0, Name = "Root" } }));
        Assert.Empty(a.Feed(new Pb.ServerMessage { ChannelState = new Pb.ChannelState { ChannelId = 1, Parent = 0, Name = "Lobby" } }));
        Assert.Empty(a.Feed(new Pb.ServerMessage { UserState = new Pb.UserState { Session = 3, Name = "alex", ChannelId = 1 } }));
        var output = a.Feed(new Pb.ServerMessage
        {
            StateVersion = 9,
            ServerSync = new Pb.ServerSync { Session = 3, WelcomeText = "hi", RootPermissions = Perm.All },
        });
        var snap = Assert.IsType<ServerEvent.Sync>(Assert.Single(output)).Snapshot;
        Assert.True(snap.Session == 3 && snap.WelcomeText == "hi" && snap.Version == 9);
        Assert.Equal("Neo", snap.Config.ServerName);
        Assert.Equal(["Root", "Lobby"], snap.Channels.Select(c => c.Name));
        Assert.Equal(["alex"], snap.Users.Select(u => u.Name));
        Assert.True(a.Synced);
        var t = new Pb.TextMessage { Actor = 3, Message = "x" };
        Assert.Equal([new ServerEvent.Text(new TextMessage(3, "x"))], a.Feed(new Pb.ServerMessage { Text = t }));
        a.Reset();
        Assert.False(a.Synced);
        Assert.Empty(a.Feed(new Pb.ServerMessage { Text = t }));
    }
}

public class ErrorsTests
{
    [Fact]
    public void RejectsAndCloses()
    {
        var e = ClientError.FromReject(3);
        Assert.True(e.Code == ErrorCode.WrongPassword && e.Field == ClientErrorField.Password && !e.Retriable);
        var b = ClientError.FromReject(6, "", 10);
        Assert.True(b.Code == ErrorCode.Banned && b.BanExpires == 10_000);
        Assert.Equal(ErrorCode.ProtocolError, ClientError.FromReject(42).Code);
        Assert.Equal(ErrorCode.NameTaken, ClientError.FromClose(104).Code);
        Assert.Equal(ErrorCode.Kicked, ClientError.FromClose(201).Code);
        Assert.Equal("bye", ClientError.FromClose(205, "bye").Message);
        Assert.True(ClientError.FromClose(205).Retriable);
        Assert.Equal(ErrorCode.Unimplemented, ClientError.FromClose(4).Code);
        Assert.Equal(ErrorCode.Closed, ClientError.FromClose(999).Code);
    }

    [Fact]
    public void JoinFieldDefaults()
    {
        Assert.Equal(ClientErrorField.Address, new ClientError(ErrorCode.Unreachable, "", true).JoinField);
        Assert.Equal(ClientErrorField.Address, new ClientError(ErrorCode.CertUntrusted, "", false).JoinField);
        Assert.Null(new ClientError(ErrorCode.Banned, "", false).JoinField);
    }
}
