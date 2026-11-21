// A port of macos/Tests/NeoKitTests/CommandsTests.swift.

using System.Runtime.CompilerServices;
using Google.Protobuf;
using Neo.Core;
using Pb = Neo.V1;

namespace Neo.Core.Tests;

public class CommandsTests
{
    private static bool Bytes(ByteString b, params byte[] expected) => b.Span.SequenceEqual(expected);

    /// <summary>One sample of every command, with what its ClientMessage must hold.</summary>
    internal static readonly (ClientCommand Cmd, Func<Pb.ClientMessage, bool> Check)[] Samples =
    [
        (
            new ClientCommand.UserState(new UserStateChange(
                Session: 7, Channel: 3, Mute: true, SelfDeaf: false, Comment: "", ListeningAdd: (ValueList<uint>)[4],
                ListeningVolume: new Dictionary<uint, float> { [4] = 0.5f }, PluginContext: ByteString.CopyFrom(1, 2))),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.UserState) return false;
                var v = m.UserState;
                return v.Session == 7 && v.ChannelId == 3 && v.HasMute && v.Mute && v.HasSelfDeaf && !v.SelfDeaf
                    && !v.HasDeaf && !v.HasSelfMute && v.HasComment && v.Comment == "" && !v.HasRecording
                    && v.ListeningAdd.SequenceEqual([4u]) && v.ListeningRemove.Count == 0
                    && v.ListeningVolume.Count == 1 && v.ListeningVolume[4] == 0.5f
                    && Bytes(v.PluginContext, 1, 2) && !v.HasPluginIdentity;
            }
        ),
        (
            new ClientCommand.ChannelCreate(2, "New", Temporary: true),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.ChannelCreate) return false;
                var v = m.ChannelCreate;
                return v.Parent == 2 && v.Name == "New" && v.Description == "" && v.Position == 0 && v.Temporary && v.MaxUsers == 0;
            }
        ),
        (
            new ClientCommand.ChannelUpdate(5, Name: "Renamed", Position: -1, LinksAdd: [1], LinksRemove: [2]),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.ChannelUpdate) return false;
                var v = m.ChannelUpdate;
                return v.ChannelId == 5 && v.HasName && v.Name == "Renamed" && v.HasPosition && v.Position == -1
                    && !v.HasParent && !v.HasDescription && !v.HasMaxUsers && v.LinksAdd.SequenceEqual([1u])
                    && v.LinksRemove.SequenceEqual([2u]);
            }
        ),
        (
            new ClientCommand.ChannelRemove(9),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.ChannelRemove && m.ChannelRemove.ChannelId == 9
        ),
        (
            new ClientCommand.Text("hi **there**", Sessions: [3], Channels: [1], Trees: [0], Attachments: [ByteString.CopyFrom(0xab)]),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.Text) return false;
                var v = m.Text;
                return v.Sessions.SequenceEqual([3u]) && v.ChannelIds.SequenceEqual([1u]) && v.TreeIds.SequenceEqual([0u])
                    && v.Message == "hi **there**" && v.Attachments.Count == 1 && Bytes(v.Attachments[0], 0xab);
            }
        ),
        (
            new ClientCommand.VoiceTarget(3, [new VoiceTargetEntry(Sessions: [4, 5]), new VoiceTargetEntry(Channel: 2, Group: "admin", Links: true, Children: true)]),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.VoiceTarget || m.VoiceTarget.Id != 3 || m.VoiceTarget.Targets.Count != 2) return false;
                var a = m.VoiceTarget.Targets[0];
                var b = m.VoiceTarget.Targets[1];
                return a.Sessions.SequenceEqual([4u, 5u]) && !a.HasChannelId && a.Group == "" && !a.Links
                    && b.HasChannelId && b.ChannelId == 2 && b.Group == "admin" && b.Links && b.Children;
            }
        ),
        (
            new ClientCommand.Tokens(["alpha", "beta"]),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.Tokens && m.Tokens.Tokens.SequenceEqual(["alpha", "beta"])
        ),
        (
            new ClientCommand.PermissionQuery(4),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.PermissionQuery && m.PermissionQuery.ChannelId == 4
        ),
        (
            new ClientCommand.AclGet(2),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.AclGet && m.AclGet.ChannelId == 2
        ),
        (
            new ClientCommand.AclSet(new AclState(
                2, false, [new Group("mods", Add: [1], Remove: [2], InheritedMembers: [9])],
                [new AclEntry(ApplyHere: true, ApplySubs: false, Group: "mods", Grant: Perm.Kick, Deny: Perm.Speak),
                 new AclEntry(UserId: 4, Grant: Perm.Enter)])),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.AclSet) return false;
                var v = m.AclSet;
                if (v.ChannelId != 2 || v.InheritAcls || v.Groups.Count != 1 || v.Acls.Count != 2) return false;
                var g = v.Groups[0];
                var a = v.Acls[0];
                var b = v.Acls[1];
                return g.Name == "mods" && g.Add.SequenceEqual([1u]) && g.Remove.SequenceEqual([2u]) && g.InheritedMembers.Count == 0
                    && a.ApplyHere && !a.ApplySubs && a.HasGroup && a.Group == "mods" && !a.HasUserId
                    && a.Grant == Perm.Kick && a.Deny == Perm.Speak
                    && b.HasUserId && b.UserId == 4 && !b.HasGroup && b.Grant == Perm.Enter;
            }
        ),
        (
            new ClientCommand.QueryUsers(Ids: [1], Names: ["Alice"]),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.QueryUsers && m.QueryUsers.Ids.SequenceEqual([1u])
                && m.QueryUsers.Names.SequenceEqual(["Alice"])
        ),
        (
            new ClientCommand.Kick(3, "spam", Ban: true, BanDurationS: 3600),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.Kick && m.Kick.Session == 3 && m.Kick.Reason == "spam"
                && m.Kick.Ban && m.Kick.BanDurationS == 3600
        ),
        (new ClientCommand.BanListGet(), m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.BanListGet),
        (
            new ClientCommand.BanListSet([
                new Ban("spammer", "spam", 1_700_000_000_500, Address: "203.0.113.7", MaskBits: 32, DurationS: 60, BannedBy: "Alice"),
                new Ban("v6", "", 0, Address: "2001:db8::1", MaskBits: 128, Fingerprint: "ab"),
            ]),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.BanListSet || m.BanListSet.Bans.Count != 2) return false;
                var a = m.BanListSet.Bans[0];
                var b = m.BanListSet.Bans[1];
                return Bytes(a.Address, 203, 0, 113, 7) && a.MaskBits == 32 && a.Fingerprint == "" && a.Name == "spammer"
                    && a.Reason == "spam" && a.StartUnix == 1_700_000_000 && a.DurationS == 60 && a.BannedBy == ""
                    && b.Address.Length == 16 && b.Address[0] == 0x20 && b.Address[15] == 1 && b.Fingerprint == "ab";
            }
        ),
        (new ClientCommand.Register(), m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.Register && m.Register.Session == 0),
        (new ClientCommand.UserListGet(), m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.UserListGet),
        (
            new ClientCommand.UserListUpdate(4, Name: "Bob2"),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.UserListUpdate && m.UserListUpdate.UserId == 4
                && m.UserListUpdate.HasName && m.UserListUpdate.Name == "Bob2" && !m.UserListUpdate.Remove
        ),
        (new ClientCommand.KeyLinkCreate(), m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.KeyLinkCreate),
        (
            new ClientCommand.KeyList(UserId: 9),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.KeyList && m.KeyList.HasUserId && m.KeyList.UserId == 9
        ),
        (
            new ClientCommand.KeyRemove("abc"),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.KeyRemove && m.KeyRemove.Fingerprint == "abc"
        ),
        (
            new ClientCommand.UserStatsGet(Session: 5, StatsOnly: true),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.UserStatsGet && m.UserStatsGet.Session == 5 && m.UserStatsGet.StatsOnly
        ),
        (
            new ClientCommand.PluginData([2, 3], "game", ByteString.CopyFrom(7)),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.PluginData && m.PluginData.Receivers.SequenceEqual([2u, 3u])
                && m.PluginData.DataId == "game" && Bytes(m.PluginData.Data, 7)
        ),
        (
            new ClientCommand.ScreenShareStart("vp09.00.10.08", 1280, 720, 30, true, 2,
                [new ScreenShareLayer(1280, 720, 3_000_000, Transcoded: true)], 3),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.ScreenShareStart || m.ScreenShareStart.Layers.Count != 1) return false;
                var v = m.ScreenShareStart;
                return v.Codec == "vp09.00.10.08" && v.CodedWidth == 1280 && v.CodedHeight == 720 && v.Framerate == 30
                    && v.HasAudio && v.AudioChannels == 2 && v.Layers[0].Bitrate == 3_000_000 && !v.Layers[0].Transcoded
                    && v.TemporalLayers == 3;
            }
        ),
        (
            new ClientCommand.ScreenShareUpdate(true),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.ScreenShareUpdate && m.ScreenShareUpdate.HasAudio
        ),
        (new ClientCommand.ScreenShareStop(), m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.ScreenShareStop),
        (
            new ClientCommand.ScreenShareWatch(4, true),
            m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.ScreenShareWatch && m.ScreenShareWatch.Session == 4 && m.ScreenShareWatch.Watch
        ),
        (
            new ClientCommand.ServerConfigSet(
                new ServerConfigChanges { ServerName = "Den", MaxUsers = 3, WelcomeText = "" },
                [ServerConfigField.MaxBandwidth, ServerConfigField.MaxBandwidth, ServerConfigField.AllowRecording]),
            m =>
            {
                if (m.MsgCase != Pb.ClientMessage.MsgOneofCase.ServerConfigSet) return false;
                var v = m.ServerConfigSet;
                return v.HasServerName && v.ServerName == "Den" && v.HasMaxUsers && v.MaxUsers == 3 && v.HasWelcomeText
                    && v.WelcomeText == "" && !v.HasRegisteredOnly && !v.HasMaxBandwidth
                    && v.ResetFields.SequenceEqual(["max_bandwidth", "allow_recording"]);
            }
        ),
        (new ClientCommand.ServerStatusGet(), m => m.MsgCase == Pb.ClientMessage.MsgOneofCase.ServerStatusGet),
    ];

    public static IEnumerable<object[]> SampleIndexes => Enumerable.Range(0, 28).Select(i => new object[] { i });

    /// <summary>The ClientMessage oneof's field names, read from neo.proto.</summary>
    private static List<string> ProtoClientMessageFields([CallerFilePath] string here = "")
    {
        // dotnet/tests/Neo.Core.Tests/CommandsTests.cs -> the repository root.
        var root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(here)!, "..", "..", ".."));
        var text = File.ReadAllText(Path.Combine(root, "proto", "neo", "v1", "neo.proto"));
        var start = text.IndexOf("message ClientMessage {", StringComparison.Ordinal);
        if (start < 0) return [];
        start += "message ClientMessage {".Length;
        var end = text.IndexOf("\n}\n", start, StringComparison.Ordinal);
        if (end < 0) return [];
        var output = new List<string>();
        foreach (var line in text[start..end].Split('\n'))
        {
            var t = line.Trim();
            if (t.StartsWith("//", StringComparison.Ordinal) || !t.EndsWith(';') || t.StartsWith("uint32 req", StringComparison.Ordinal)) continue;
            var parts = t.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 4 && parts[2] == "=") output.Add(parts[1]);
        }
        return output;
    }

    internal static string Camel(string snake)
    {
        var parts = snake.Split('_', StringSplitOptions.RemoveEmptyEntries);
        return string.Concat(parts.Select((p, i) => i == 0 ? p : char.ToUpperInvariant(p[0]) + p[1..]));
    }

    [Fact]
    public void ThereAre28CommandsOnePerType()
    {
        Assert.Equal(28, ClientCommand.AllTypes.Count);
        Assert.Equal(28, ClientCommand.AllTypes.Distinct().Count());
        Assert.Equal(28, Samples.Length);
        Assert.True(Samples.Select(s => s.Cmd.Type).ToHashSet().SetEquals(ClientCommand.AllTypes));
    }

    [Fact]
    public void TheTypesAreExactlyTheProtoCasesTheUiMaySend()
    {
        var fields = ProtoClientMessageFields().Select(Camel).ToList();
        // The handshake, pings and E2EE are libneo's; so are the camera
        // messages (neo_send refuses them: neo_camera_* send them).
        string[] engineOwned = ["hello", "authenticate", "ping", "senderKeys", "keyRequest", "cameraStart", "cameraStop", "cameraWatch"];
        Assert.Equal(36, fields.Count);
        Assert.True(fields.Except(engineOwned).ToHashSet().SetEquals(ClientCommand.AllTypes));
    }

    [Theory]
    [MemberData(nameof(SampleIndexes))]
    public void EachCommandMapsToItsClientMessage(int i)
    {
        var (cmd, check) = Samples[i];
        var m = CommandMapping.ClientMessage(cmd);
        Assert.Equal(0u, m.Req);
        Assert.True(check(m), $"{cmd.Type} mapped wrong: {m}");
        // The oneof field that is set must be the command's type.
        var field = Pb.ClientMessage.Descriptor.FindFieldByNumber((int)m.MsgCase);
        Assert.Equal(cmd.Type, Camel(field.Name));
        // And it survives the wire.
        Assert.Equal(m, Pb.ClientMessage.Parser.ParseFrom(m.ToByteArray()));
    }

    [Fact]
    public void ResultsMapRepliesAndErrors()
    {
        var ok = new Pb.ServerMessage { Result = new Pb.Result { Code = Pb.Code.Ok, ChannelId = 77, Session = 5 } };
        Assert.Equal(CommandResult.Ok(new CommandReply.Channel(77)), CommandMapping.Result(new ClientCommand.ChannelCreate(0, "x"), ok));
        Assert.Equal(CommandResult.Ok(new CommandReply.Session(5)), CommandMapping.Result(new ClientCommand.Register(), ok));
        Assert.Equal(CommandResult.Ok(), CommandMapping.Result(new ClientCommand.Kick(2), ok));

        var bad = new Pb.ServerMessage
        {
            Result = new Pb.Result { Code = Pb.Code.PermissionDenied, Permission = Perm.Kick, ChannelId = 3, Message = "permission denied: Kick" },
        };
        Assert.Equal(
            CommandResult.Fail(new CommandError(ResultCode.PermissionDenied, "permission denied: Kick", Perm.Kick, 3)),
            CommandMapping.Result(new ClientCommand.Kick(2), bad));

        var perm = new Pb.ServerMessage
        {
            Permission = new Pb.PermissionInfo { ChannelId = 4, Permissions = (ulong)(Perm.Enter | Perm.Cached) | (1ul << 40) },
        };
        Assert.Equal(
            CommandResult.Ok(new CommandReply.Permission(4, Perm.Enter | Perm.Cached)),
            CommandMapping.Result(new ClientCommand.PermissionQuery(4), perm));
        // A reply of the wrong shape is an internal error, not a success.
        var err = Assert.IsType<CommandResult.Failure>(CommandMapping.Result(new ClientCommand.PermissionQuery(4), ok)).Error;
        Assert.Equal(ResultCode.Internal, err.Code);

        var keys = new Pb.ServerMessage { Keys = new Pb.KeyListResult { Fingerprints = { "a", "b" } } };
        Assert.Equal(CommandResult.Ok(new CommandReply.Keys(["a", "b"])), CommandMapping.Result(new ClientCommand.KeyList(), keys));
    }

    [Fact]
    public void ResultCodesByNumber()
    {
        Assert.Null(ResultCodes.FromWire(0));
        Assert.Equal(ResultCode.PermissionDenied, ResultCodes.FromWire(1));
        Assert.Equal(ResultCode.Internal, ResultCodes.FromWire(19));
        Assert.Null(ResultCodes.FromWire(20));
    }
}
