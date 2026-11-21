// Every request the UI can make of the server, and how each maps to a
// neo.v1.ClientMessage. A port of macos/Sources/NeoKit/Commands.swift
// (web/src/contracts/commands.ts plus the command half of
// web/src/engine/mapping.ts).
//
// The case names are exactly the ClientMessage oneof cases they map to
// (CommandsTests checks the set against neo.proto's). The handshake
// (hello, authenticate), ping and E2EE are the core's own business; blobs go
// through the engine's blob calls.

using Google.Protobuf;
using Pb = Neo.V1;

namespace Neo.Core;

public sealed record VoiceTargetEntry(
    ValueList<uint> Sessions = default,
    uint? Channel = null,
    /// <summary>Restrict the channel's users to this group.</summary>
    string Group = "",
    bool Links = false,
    bool Children = false);

/// <summary>Change your own state (Session null / 0) or, with permission, another's.</summary>
public sealed record UserStateChange(
    uint? Session = null,
    uint? Channel = null,
    bool? Mute = null,
    bool? Deaf = null,
    bool? Suppress = null,
    bool? SelfMute = null,
    bool? SelfDeaf = null,
    bool? PrioritySpeaker = null,
    bool? Recording = null,
    /// <summary>"" clears; long comments go through a blob.</summary>
    string? Comment = null,
    bool? ResetAvatar = null,
    ValueList<uint>? ListeningAdd = null,
    ValueList<uint>? ListeningRemove = null,
    ValueMap<uint, float>? ListeningVolume = null,
    ByteString? PluginContext = null,
    string? PluginIdentity = null);

/// <summary>The server-wide settings an admin may change (ServerConfigSet); null = unchanged.</summary>
public sealed record ServerConfigChanges
{
    public string? ServerName { get; init; }
    public uint? MaxUsers { get; init; }
    public bool? RegisteredOnly { get; init; }
    public uint? MaxBandwidth { get; init; }
    public bool? AllowRecording { get; init; }
    public bool? ScreenShareEnabled { get; init; }
    public bool? CameraEnabled { get; init; }
    public uint? TextMessageLength { get; init; }
    public uint? MaxAttachmentBytes { get; init; }
    public uint? MaxAvatarBytes { get; init; }
    public uint? MessageLimit { get; init; }
    public uint? MessageBurst { get; init; }
    public uint? ChannelNestingLimit { get; init; }
    public string? WelcomeText { get; init; }
}

/// <summary>A setting of ServerConfigChanges by name; RawValue is its protocol name (reset_fields).</summary>
public enum ServerConfigField
{
    ServerName,
    MaxUsers,
    RegisteredOnly,
    MaxBandwidth,
    AllowRecording,
    ScreenShareEnabled,
    CameraEnabled,
    TextMessageLength,
    MaxAttachmentBytes,
    MaxAvatarBytes,
    MessageLimit,
    MessageBurst,
    ChannelNestingLimit,
    WelcomeText,
}

public static class ServerConfigFields
{
    public static string RawValue(this ServerConfigField f) => f switch
    {
        ServerConfigField.ServerName => "server_name",
        ServerConfigField.MaxUsers => "max_users",
        ServerConfigField.RegisteredOnly => "registered_only",
        ServerConfigField.MaxBandwidth => "max_bandwidth",
        ServerConfigField.AllowRecording => "allow_recording",
        ServerConfigField.ScreenShareEnabled => "screen_share_enabled",
        ServerConfigField.CameraEnabled => "camera_enabled",
        ServerConfigField.TextMessageLength => "text_message_length",
        ServerConfigField.MaxAttachmentBytes => "max_attachment_bytes",
        ServerConfigField.MaxAvatarBytes => "max_avatar_bytes",
        ServerConfigField.MessageLimit => "message_limit",
        ServerConfigField.MessageBurst => "message_burst",
        ServerConfigField.ChannelNestingLimit => "channel_nesting_limit",
        _ => "welcome_text",
    };
}

public abstract record ClientCommand
{
    private ClientCommand() { }

    public sealed record UserState(UserStateChange Change) : ClientCommand;

    public sealed record ChannelCreate(
        uint Parent, string Name, string Description = "", int Position = 0, bool Temporary = false, uint MaxUsers = 0)
        : ClientCommand;

    public sealed record ChannelUpdate(
        uint Channel, uint? Parent = null, string? Name = null, string? Description = null, int? Position = null,
        uint? MaxUsers = null, ValueList<uint> LinksAdd = default, ValueList<uint> LinksRemove = default) : ClientCommand;

    public sealed record ChannelRemove(uint Channel) : ClientCommand;

    public sealed record Text(
        string Message, ValueList<uint> Sessions = default, ValueList<uint> Channels = default,
        ValueList<uint> Trees = default, ValueList<ByteString> Attachments = default) : ClientCommand;

    /// <summary>Define (or, with Targets empty, clear) voice target id 1..30.</summary>
    public sealed record VoiceTarget(uint Id, ValueList<VoiceTargetEntry> Targets) : ClientCommand;

    public sealed record Tokens(ValueList<string> Values) : ClientCommand;
    public sealed record PermissionQuery(uint Channel) : ClientCommand;
    public sealed record AclGet(uint Channel) : ClientCommand;

    /// <summary>Replaces the channel's own groups and entries (inherited ones are ignored).</summary>
    public sealed record AclSet(AclState State) : ClientCommand;

    public sealed record QueryUsers(ValueList<uint> Ids = default, ValueList<string> Names = default) : ClientCommand;

    /// <summary>BanDurationS 0 = permanent (only with Ban).</summary>
    public sealed record Kick(uint Session, string Reason = "", bool Ban = false, uint BanDurationS = 0) : ClientCommand;

    public sealed record BanListGet : ClientCommand;
    public sealed record BanListSet(ValueList<Ban> Bans) : ClientCommand;

    /// <summary>Register a connected user (yourself when Session is null).</summary>
    public sealed record Register(uint? Session = null) : ClientCommand;

    public sealed record UserListGet : ClientCommand;
    public sealed record UserListUpdate(uint UserId, string? Name = null, bool Remove = false) : ClientCommand;
    public sealed record KeyLinkCreate : ClientCommand;

    /// <summary>null = your own account.</summary>
    public sealed record KeyList(uint? UserId = null) : ClientCommand;

    public sealed record KeyRemove(string Fingerprint) : ClientCommand;

    /// <summary>Session null = yourself.</summary>
    public sealed record UserStatsGet(uint? Session = null, bool StatsOnly = false) : ClientCommand;

    public sealed record PluginData(ValueList<uint> Receivers, string DataId, ByteString Data) : ClientCommand;

    public sealed record ScreenShareStart(
        string Codec, uint Width, uint Height, uint Framerate, bool HasAudio, uint AudioChannels,
        ValueList<ScreenShareLayer> Layers = default, uint TemporalLayers = 0) : ClientCommand;

    public sealed record ScreenShareUpdate(bool HasAudio) : ClientCommand;
    public sealed record ScreenShareStop : ClientCommand;
    public sealed record ScreenShareWatch(uint Session, bool Watch) : ClientCommand;

    public sealed record ServerConfigSet(ServerConfigChanges Changes, ValueList<ServerConfigField> Reset = default)
        : ClientCommand;

    public sealed record ServerStatusGet : ClientCommand;

    /// <summary>The ClientMessage oneof case name (as in neo.proto, camel-cased).</summary>
    public string Type => this switch
    {
        UserState => "userState",
        ChannelCreate => "channelCreate",
        ChannelUpdate => "channelUpdate",
        ChannelRemove => "channelRemove",
        Text => "text",
        VoiceTarget => "voiceTarget",
        Tokens => "tokens",
        PermissionQuery => "permissionQuery",
        AclGet => "aclGet",
        AclSet => "aclSet",
        QueryUsers => "queryUsers",
        Kick => "kick",
        BanListGet => "banListGet",
        BanListSet => "banListSet",
        Register => "register",
        UserListGet => "userListGet",
        UserListUpdate => "userListUpdate",
        KeyLinkCreate => "keyLinkCreate",
        KeyList => "keyList",
        KeyRemove => "keyRemove",
        UserStatsGet => "userStatsGet",
        PluginData => "pluginData",
        ScreenShareStart => "screenShareStart",
        ScreenShareUpdate => "screenShareUpdate",
        ScreenShareStop => "screenShareStop",
        ScreenShareWatch => "screenShareWatch",
        ServerConfigSet => "serverConfigSet",
        ServerStatusGet => "serverStatusGet",
        _ => throw new InvalidOperationException("unknown command"),
    };

    /// <summary>Every command type (web COMMAND_TYPES), for exhaustiveness checks.</summary>
    public static readonly IReadOnlyList<string> AllTypes =
    [
        "userState", "channelCreate", "channelUpdate", "channelRemove", "text", "voiceTarget", "tokens",
        "permissionQuery", "aclGet", "aclSet", "queryUsers", "kick", "banListGet", "banListSet", "register",
        "userListGet", "userListUpdate", "keyLinkCreate", "keyList", "keyRemove", "userStatsGet", "pluginData",
        "screenShareStart", "screenShareUpdate", "screenShareStop", "screenShareWatch", "serverConfigSet",
        "serverStatusGet",
    ];
}

/// <summary>What a successful command resolves with (web CommandReplies).</summary>
public abstract record CommandReply
{
    private CommandReply() { }

    public sealed record None : CommandReply;
    public sealed record Channel(uint Id) : CommandReply;
    /// <summary>ChannelId: Swift's `channel` (a nested record is named Channel).</summary>
    public sealed record Permission(uint ChannelId, uint Permissions) : CommandReply;
    public sealed record Acl(AclState State) : CommandReply;
    public sealed record QueryUsers(ValueList<uint> Ids, ValueList<string> Names) : CommandReply;
    public sealed record Bans(ValueList<Ban> List) : CommandReply;
    public sealed record Session(uint Id) : CommandReply;
    public sealed record Users(ValueList<RegisteredUser> List) : CommandReply;
    public sealed record KeyLinkCode(global::Neo.Core.KeyLinkCode Code) : CommandReply;
    public sealed record Keys(ValueList<string> Fingerprints) : CommandReply;
    public sealed record UserStats(global::Neo.Core.UserStats Stats) : CommandReply;
    public sealed record ShareStarted(uint ShareId) : CommandReply;

    /// <summary>The admin status reply, left as the wire message: its window is a later milestone.</summary>
    public sealed record ServerStatus(Pb.ServerStatus Status) : CommandReply;
}

/// <summary>Swift's Result&lt;CommandReply, CommandError&gt;.</summary>
public abstract record CommandResult
{
    private CommandResult() { }

    public sealed record Success(CommandReply Reply) : CommandResult;
    public sealed record Failure(CommandError Error) : CommandResult;

    public static CommandResult Ok(CommandReply? reply = null) => new Success(reply ?? new CommandReply.None());
    public static CommandResult Fail(CommandError error) => new Failure(error);

    public bool IsSuccess => this is Success;
}

// app -> server

public static class CommandMapping
{
    /// <summary>The permission mask on the wire (uint64) from the app's uint.</summary>
    public static ulong PermToWire(uint v) => v;

    /// <summary>The app's mask from the wire: the low 32 bits hold every Mumble bit.</summary>
    public static uint PermFromWire(ulong v) => unchecked((uint)v);

    internal static long UnixFromMs(double ms) => (long)Math.Floor(ms / 1000);

    internal static Pb.Group Group(Group g)
    {
        var w = new Pb.Group { Name = g.Name, Inherited = g.Inherited, Inherit = g.Inherit, Inheritable = g.Inheritable };
        w.Add.AddRange(g.Add);
        w.Remove.AddRange(g.Remove);
        return w;
    }

    internal static Pb.AclEntry AclEntry(AclEntry a)
    {
        var w = new Pb.AclEntry
        {
            ApplyHere = a.ApplyHere,
            ApplySubs = a.ApplySubs,
            Inherited = a.Inherited,
            Grant = PermToWire(a.Grant),
            Deny = PermToWire(a.Deny),
        };
        if (a.UserId is { } u) w.UserId = u;
        if (a.Group is { } g) w.Group = g;
        return w;
    }

    internal static Pb.Ban Ban(Ban b) => new()
    {
        Address = AddressText.Bytes(b.Address),
        MaskBits = b.MaskBits,
        Fingerprint = b.Fingerprint ?? "",
        Name = b.Name,
        Reason = b.Reason,
        StartUnix = UnixFromMs(b.Start),
        DurationS = b.DurationS,
    };

    /// <summary>The ClientMessage (req left 0: the core assigns it) for a command.</summary>
    public static Pb.ClientMessage ClientMessage(ClientCommand cmd)
    {
        var m = new Pb.ClientMessage();
        switch (cmd)
        {
            case ClientCommand.UserState(var c):
            {
                var v = new Pb.UserStateChange { Session = c.Session ?? 0 };
                if (c.Channel is { } ch) v.ChannelId = ch;
                if (c.Mute is { } mute) v.Mute = mute;
                if (c.Deaf is { } deaf) v.Deaf = deaf;
                if (c.Suppress is { } sup) v.Suppress = sup;
                if (c.SelfMute is { } sm) v.SelfMute = sm;
                if (c.SelfDeaf is { } sd) v.SelfDeaf = sd;
                if (c.PrioritySpeaker is { } ps) v.PrioritySpeaker = ps;
                if (c.Recording is { } rec) v.Recording = rec;
                if (c.Comment is { } com) v.Comment = com;
                if (c.ResetAvatar is { } ra) v.ResetAvatar = ra;
                if (c.ListeningAdd is { } la) v.ListeningAdd.AddRange(la);
                if (c.ListeningRemove is { } lr) v.ListeningRemove.AddRange(lr);
                if (c.ListeningVolume is { } lv) v.ListeningVolume.Add(lv.ToDictionary());
                if (c.PluginContext is { } pc) v.PluginContext = pc;
                if (c.PluginIdentity is { } pi) v.PluginIdentity = pi;
                m.UserState = v;
                break;
            }
            case ClientCommand.ChannelCreate c:
                m.ChannelCreate = new Pb.ChannelCreate
                {
                    Parent = c.Parent,
                    Name = c.Name,
                    Description = c.Description,
                    Position = c.Position,
                    Temporary = c.Temporary,
                    MaxUsers = c.MaxUsers,
                };
                break;
            case ClientCommand.ChannelUpdate c:
            {
                var v = new Pb.ChannelUpdate { ChannelId = c.Channel };
                if (c.Parent is { } p) v.Parent = p;
                if (c.Name is { } n) v.Name = n;
                if (c.Description is { } d) v.Description = d;
                if (c.Position is { } pos) v.Position = pos;
                if (c.MaxUsers is { } mu) v.MaxUsers = mu;
                v.LinksAdd.AddRange(c.LinksAdd);
                v.LinksRemove.AddRange(c.LinksRemove);
                m.ChannelUpdate = v;
                break;
            }
            case ClientCommand.ChannelRemove c:
                m.ChannelRemove = new Pb.ChannelRemove { ChannelId = c.Channel };
                break;
            case ClientCommand.Text c:
            {
                var v = new Pb.TextMessageSend { Message = c.Message };
                v.Sessions.AddRange(c.Sessions);
                v.ChannelIds.AddRange(c.Channels);
                v.TreeIds.AddRange(c.Trees);
                v.Attachments.AddRange(c.Attachments);
                m.Text = v;
                break;
            }
            case ClientCommand.VoiceTarget c:
            {
                var v = new Pb.VoiceTargetSet { Id = c.Id };
                foreach (var t in c.Targets)
                {
                    var w = new Pb.VoiceTargetSet.Types.Target { Group = t.Group, Links = t.Links, Children = t.Children };
                    w.Sessions.AddRange(t.Sessions);
                    if (t.Channel is { } ch) w.ChannelId = ch;
                    v.Targets.Add(w);
                }
                m.VoiceTarget = v;
                break;
            }
            case ClientCommand.Tokens c:
            {
                var v = new Pb.TokensSet();
                v.Tokens.AddRange(c.Values);
                m.Tokens = v;
                break;
            }
            case ClientCommand.PermissionQuery c:
                m.PermissionQuery = new Pb.PermissionQuery { ChannelId = c.Channel };
                break;
            case ClientCommand.AclGet c:
                m.AclGet = new Pb.AclGet { ChannelId = c.Channel };
                break;
            case ClientCommand.AclSet(var acl):
            {
                var v = new Pb.AclSet { ChannelId = acl.Channel, InheritAcls = acl.InheritAcls };
                v.Groups.AddRange(acl.Groups.Select(Group));
                v.Acls.AddRange(acl.Acls.Select(AclEntry));
                m.AclSet = v;
                break;
            }
            case ClientCommand.QueryUsers c:
            {
                var v = new Pb.QueryUsers();
                v.Ids.AddRange(c.Ids);
                v.Names.AddRange(c.Names);
                m.QueryUsers = v;
                break;
            }
            case ClientCommand.Kick c:
                m.Kick = new Pb.Kick { Session = c.Session, Reason = c.Reason, Ban = c.Ban, BanDurationS = c.BanDurationS };
                break;
            case ClientCommand.BanListGet:
                m.BanListGet = new Pb.BanListGet();
                break;
            case ClientCommand.BanListSet c:
            {
                var v = new Pb.BanListSet();
                v.Bans.AddRange(c.Bans.Select(Ban));
                m.BanListSet = v;
                break;
            }
            case ClientCommand.Register c:
                m.Register = new Pb.RegisterUser { Session = c.Session ?? 0 };
                break;
            case ClientCommand.UserListGet:
                m.UserListGet = new Pb.UserListGet();
                break;
            case ClientCommand.UserListUpdate c:
            {
                var v = new Pb.UserListUpdate { UserId = c.UserId, Remove = c.Remove };
                if (c.Name is { } n) v.Name = n;
                m.UserListUpdate = v;
                break;
            }
            case ClientCommand.KeyLinkCreate:
                m.KeyLinkCreate = new Pb.KeyLinkCreate();
                break;
            case ClientCommand.KeyList c:
            {
                var v = new Pb.KeyList();
                if (c.UserId is { } u) v.UserId = u;
                m.KeyList = v;
                break;
            }
            case ClientCommand.KeyRemove c:
                m.KeyRemove = new Pb.KeyRemove { Fingerprint = c.Fingerprint };
                break;
            case ClientCommand.UserStatsGet c:
                m.UserStatsGet = new Pb.UserStatsGet { Session = c.Session ?? 0, StatsOnly = c.StatsOnly };
                break;
            case ClientCommand.PluginData c:
            {
                var v = new Pb.PluginDataSend { DataId = c.DataId, Data = c.Data };
                v.Receivers.AddRange(c.Receivers);
                m.PluginData = v;
                break;
            }
            case ClientCommand.ScreenShareStart c:
            {
                var v = new Pb.ScreenShareStart
                {
                    Codec = c.Codec,
                    CodedWidth = c.Width,
                    CodedHeight = c.Height,
                    Framerate = c.Framerate,
                    HasAudio = c.HasAudio,
                    AudioChannels = c.AudioChannels,
                    TemporalLayers = c.TemporalLayers,
                };
                v.Layers.AddRange(c.Layers.Select(l => new Pb.ScreenShareLayer
                {
                    Width = l.Width,
                    Height = l.Height,
                    Bitrate = l.Bitrate,
                    Transcoded = false,
                }));
                m.ScreenShareStart = v;
                break;
            }
            case ClientCommand.ScreenShareUpdate c:
                m.ScreenShareUpdate = new Pb.ScreenShareUpdate { HasAudio = c.HasAudio };
                break;
            case ClientCommand.ScreenShareStop:
                m.ScreenShareStop = new Pb.ScreenShareStop();
                break;
            case ClientCommand.ScreenShareWatch c:
                m.ScreenShareWatch = new Pb.ScreenShareWatch { Session = c.Session, Watch = c.Watch };
                break;
            case ClientCommand.ServerConfigSet(var c, var reset):
            {
                var v = new Pb.ServerConfigSet();
                if (c.ServerName is { } sn) v.ServerName = sn;
                if (c.MaxUsers is { } mu) v.MaxUsers = mu;
                if (c.RegisteredOnly is { } ro) v.RegisteredOnly = ro;
                if (c.MaxBandwidth is { } mb) v.MaxBandwidth = mb;
                if (c.AllowRecording is { } ar) v.AllowRecording = ar;
                if (c.ScreenShareEnabled is { } se) v.ScreenShareEnabled = se;
                if (c.CameraEnabled is { } ce) v.CameraEnabled = ce;
                if (c.TextMessageLength is { } tl) v.TextMessageLength = tl;
                if (c.MaxAttachmentBytes is { } ab) v.MaxAttachmentBytes = ab;
                if (c.MaxAvatarBytes is { } avb) v.MaxAvatarBytes = avb;
                if (c.MessageLimit is { } ml) v.MessageLimit = ml;
                if (c.MessageBurst is { } mbu) v.MessageBurst = mbu;
                if (c.ChannelNestingLimit is { } cn) v.ChannelNestingLimit = cn;
                if (c.WelcomeText is { } wt) v.WelcomeText = wt;
                // Each field once, first occurrence first.
                v.ResetFields.AddRange(reset.Distinct().Select(f => f.RawValue()));
                m.ServerConfigSet = v;
                break;
            }
            case ClientCommand.ServerStatusGet:
                m.ServerStatusGet = new Pb.ServerStatusGet();
                break;
        }
        return m;
    }

    // replies

    /// <summary>The CommandError for a Result with a non-OK code.</summary>
    public static CommandError Error(Pb.Result r)
    {
        var code = ResultCodes.FromWire((int)r.Code) ?? ResultCode.Internal;
        var e = new CommandError(code, r.Message.Length == 0 ? code.RawValue() : r.Message);
        if (r.Permission != 0) e = e with { Permission = PermFromWire(r.Permission) };
        if (r.ChannelId != 0) e = e with { Channel = r.ChannelId };
        if (r.Session != 0) e = e with { Session = r.Session };
        return e;
    }

    /// <summary>
    /// The typed result of a command from its reply: a Result with an error
    /// code is that error; otherwise the reply must have the command's shape.
    /// </summary>
    public static CommandResult Result(ClientCommand cmd, Pb.ServerMessage reply)
    {
        var msg = reply.MsgCase;
        if (msg == Pb.ServerMessage.MsgOneofCase.Result && reply.Result.Code != Pb.Code.Ok)
        {
            return CommandResult.Fail(Error(reply.Result));
        }
        var shown = msg == Pb.ServerMessage.MsgOneofCase.None ? "none" : msg.ToString();
        var unexpected = CommandResult.Fail(new CommandError(
            ResultCode.Internal, $"Unexpected reply {(shown.Length > 40 ? shown[..40] : shown)} to {cmd.Type}."));
        switch (cmd, msg)
        {
            case (ClientCommand.PermissionQuery, Pb.ServerMessage.MsgOneofCase.Permission):
                return CommandResult.Ok(new CommandReply.Permission(
                    reply.Permission.ChannelId, PermFromWire(reply.Permission.Permissions)));
            case (ClientCommand.AclGet, Pb.ServerMessage.MsgOneofCase.Acl):
                return CommandResult.Ok(new CommandReply.Acl(Mapping.AclState(reply.Acl)));
            case (ClientCommand.QueryUsers, Pb.ServerMessage.MsgOneofCase.QueryUsers):
                return CommandResult.Ok(new CommandReply.QueryUsers(
                    reply.QueryUsers.Ids.ToValueList(), reply.QueryUsers.Names.ToValueList()));
            case (ClientCommand.BanListGet, Pb.ServerMessage.MsgOneofCase.BanList):
                return CommandResult.Ok(new CommandReply.Bans(reply.BanList.Bans.Select(Mapping.Ban).ToValueList()));
            case (ClientCommand.UserListGet, Pb.ServerMessage.MsgOneofCase.UserList):
                return CommandResult.Ok(new CommandReply.Users(
                    reply.UserList.Users.Select(Mapping.RegisteredUser).ToValueList()));
            case (ClientCommand.KeyLinkCreate, Pb.ServerMessage.MsgOneofCase.KeyLinkCode):
                return CommandResult.Ok(new CommandReply.KeyLinkCode(
                    new KeyLinkCode(reply.KeyLinkCode.Code, reply.KeyLinkCode.ExpiresUnix * 1000.0)));
            case (ClientCommand.KeyList, Pb.ServerMessage.MsgOneofCase.Keys):
                return CommandResult.Ok(new CommandReply.Keys(reply.Keys.Fingerprints.ToValueList()));
            case (ClientCommand.UserStatsGet, Pb.ServerMessage.MsgOneofCase.UserStats):
                return CommandResult.Ok(new CommandReply.UserStats(Mapping.UserStats(reply.UserStats)));
            case (ClientCommand.ServerStatusGet, Pb.ServerMessage.MsgOneofCase.ServerStatus):
                return CommandResult.Ok(new CommandReply.ServerStatus(reply.ServerStatus));
            case (ClientCommand.ScreenShareStart, Pb.ServerMessage.MsgOneofCase.ScreenShareStarted):
                return CommandResult.Ok(new CommandReply.ShareStarted(reply.ScreenShareStarted.ShareId));
            case (ClientCommand.ChannelCreate, Pb.ServerMessage.MsgOneofCase.Result):
                return CommandResult.Ok(new CommandReply.Channel(reply.Result.ChannelId));
            case (ClientCommand.Register, Pb.ServerMessage.MsgOneofCase.Result):
                return CommandResult.Ok(new CommandReply.Session(reply.Result.Session));
            case (ClientCommand.PermissionQuery or ClientCommand.AclGet or ClientCommand.QueryUsers
                or ClientCommand.BanListGet or ClientCommand.UserListGet or ClientCommand.KeyLinkCreate
                or ClientCommand.KeyList or ClientCommand.UserStatsGet or ClientCommand.ServerStatusGet
                or ClientCommand.ScreenShareStart or ClientCommand.ChannelCreate or ClientCommand.Register, _):
                return unexpected;
            case (_, Pb.ServerMessage.MsgOneofCase.Result):
                return CommandResult.Ok();
            default:
                return unexpected;
        }
    }
}
