// Plain application types: what the UI renders and the engine produces.
// A port of macos/Sources/NeoKit/Domain.swift (itself a port of
// web/src/contracts/domain.ts). Nothing here touches the generated protobuf
// messages; Mapping.cs is the only bridge between these types and neo.proto.
//
// Conventions (as on the web and the Mac): ids are uint (the wire's uint32);
// the root channel is Channel.RootId; permission masks are uint (every Mumble
// bit fits); hashes are raw SHA-256 bytes (ByteString: immutable, compared by
// value); times are milliseconds since the epoch. Swift value types are
// immutable records here; lists and maps inside them are ValueList / ValueMap
// so records compare by value.

using Google.Protobuf;

namespace Neo.Core;

public readonly record struct Vec3(float X, float Y, float Z);

/// <summary>Why a recipient hears a voice frame (the s->c datagram context byte).</summary>
public enum VoiceContext { Normal, Shout, Whisper, Listen, Loopback }

public sealed record Channel(
    uint Id,
    /// <summary>null only for the root channel.</summary>
    uint? Parent,
    string Name,
    /// <summary>Inline description; null when only DescriptionHash is known.</summary>
    string? Description = null,
    /// <summary>Blob hash of a long description.</summary>
    ByteString? DescriptionHash = null,
    int Position = 0,
    bool Temporary = false,
    /// <summary>0 = unlimited.</summary>
    uint MaxUsers = 0,
    ValueList<uint> Links = default,
    /// <summary>Whether you may enter it (computed by the server for you).</summary>
    bool CanEnter = true,
    /// <summary>Whether some ACL restricts entering it.</summary>
    bool EnterRestricted = false)
{
    /// <summary>The root channel always exists and has no parent.</summary>
    public const uint RootId = 0;
}

/// <summary>One encoding of a share (neo.proto ScreenShareLayer).</summary>
public sealed record ScreenShareLayer(uint Width, uint Height, uint Bitrate, bool Transcoded = false);

/// <summary>A live screen share (neo.proto ScreenShareInfo). Watching is a later milestone.</summary>
public sealed record ScreenShareInfo(
    uint ShareId, string Codec, uint Width, uint Height, uint Framerate, bool HasAudio, uint AudioChannels,
    ValueList<ScreenShareLayer> Layers, uint TemporalLayers);

/// <summary>
/// A live camera (neo.proto CameraInfo): a second video next to a screen
/// share, the same pipeline without audio. Its ShareId is in the screen
/// shares' id space.
/// </summary>
public sealed record CameraInfo(
    uint ShareId,
    /// <summary>vp09.00.&lt;level&gt;.08.</summary>
    string Codec,
    /// <summary>Coded size of layer 0.</summary>
    uint Width,
    uint Height,
    /// <summary>Declared frame rate of the full stream (all temporal layers).</summary>
    uint Framerate,
    /// <summary>The sender's layers, then the server's transcoded one, if any. Never empty.</summary>
    ValueList<ScreenShareLayer> Layers,
    /// <summary>Temporal layers of the sender's layers (1..3).</summary>
    uint TemporalLayers);

public sealed record User(
    uint Session,
    string Name,
    uint Channel,
    /// <summary>Registered user id; null when unregistered.</summary>
    uint? UserId = null,
    /// <summary>Server-muted by an admin.</summary>
    bool Mute = false,
    /// <summary>Server-deafened by an admin.</summary>
    bool Deaf = false,
    /// <summary>No Speak permission in the current channel.</summary>
    bool Suppress = false,
    bool SelfMute = false,
    bool SelfDeaf = false,
    bool PrioritySpeaker = false,
    bool Recording = false,
    /// <summary>The user's live screen share; null when not sharing.</summary>
    ScreenShareInfo? ScreenShare = null,
    string? Comment = null,
    ByteString? CommentHash = null,
    ByteString? AvatarHash = null,
    /// <summary>Lowercase hex SHA-256 of the identity SPKI.</summary>
    string? Fingerprint = null,
    /// <summary>A classic Mumble client behind the server's bridge: not end-to-end encrypted.</summary>
    bool Bridged = false,
    /// <summary>Channels this user listens to.</summary>
    ValueList<uint> Listening = default,
    /// <summary>Per-channel listener volume (only known for yourself).</summary>
    ValueMap<uint, float>? ListeningVolume = null,
    string? PluginIdentity = null,
    /// <summary>The user's live camera; null when off (docs/protocol.md section 12).</summary>
    CameraInfo? Camera = null)
{
    public uint Id => Session;
}

/// <summary>A state delta for a channel: id plus only the fields that changed.</summary>
public sealed record ChannelDelta(
    uint Id,
    uint? Parent = null,
    string? Name = null,
    string? Description = null,
    ByteString? DescriptionHash = null,
    int? Position = null,
    bool? Temporary = null,
    uint? MaxUsers = null,
    /// <summary>The complete link list (snapshot or full state).</summary>
    ValueList<uint>? Links = null,
    ValueList<uint>? LinksAdd = null,
    ValueList<uint>? LinksRemove = null,
    bool? CanEnter = null,
    bool? EnterRestricted = null)
{
    /// <summary>The whole channel as a delta (a create carries every field).</summary>
    public static ChannelDelta Full(Channel c) => new(
        c.Id, Parent: c.Parent, Name: c.Name, Description: c.Description, DescriptionHash: c.DescriptionHash,
        Position: c.Position, Temporary: c.Temporary, MaxUsers: c.MaxUsers, Links: c.Links, CanEnter: c.CanEnter,
        EnterRestricted: c.EnterRestricted);
}

/// <summary>
/// A state delta for a user: session plus only the fields that changed.
/// ScreenShare and Camera are doubly optional: None = unchanged, Some(null) = ended.
/// </summary>
public sealed record UserDelta(
    uint Session,
    uint? UserId = null,
    string? Name = null,
    uint? Channel = null,
    bool? Mute = null,
    bool? Deaf = null,
    bool? Suppress = null,
    bool? SelfMute = null,
    bool? SelfDeaf = null,
    bool? PrioritySpeaker = null,
    bool? Recording = null,
    Optional<ScreenShareInfo?> ScreenShare = default,
    string? Comment = null,
    ByteString? CommentHash = null,
    ByteString? AvatarHash = null,
    string? Fingerprint = null,
    bool? Bridged = null,
    ValueList<uint>? Listening = null,
    ValueList<uint>? ListeningAdd = null,
    ValueList<uint>? ListeningRemove = null,
    ValueMap<uint, float>? ListeningVolume = null,
    string? PluginIdentity = null,
    Optional<CameraInfo?> Camera = default)
{
    /// <summary>The whole user as a delta (a join carries every field).</summary>
    public static UserDelta Full(User u) => new(
        u.Session, UserId: u.UserId, Name: u.Name, Channel: u.Channel, Mute: u.Mute, Deaf: u.Deaf,
        Suppress: u.Suppress, SelfMute: u.SelfMute, SelfDeaf: u.SelfDeaf, PrioritySpeaker: u.PrioritySpeaker,
        Recording: u.Recording, ScreenShare: Optional.Some(u.ScreenShare), Comment: u.Comment,
        CommentHash: u.CommentHash, AvatarHash: u.AvatarHash, Fingerprint: u.Fingerprint,
        Bridged: u.Bridged ? true : null, Listening: u.Listening, ListeningVolume: u.ListeningVolume,
        PluginIdentity: u.PluginIdentity, Camera: Optional.Some(u.Camera));
}

/// <summary>Server screen sharing limits (neo.proto ScreenShareConfig).</summary>
public sealed record ScreenShareConfig
{
    public bool Enabled { get; init; }
    public uint MaxWidth { get; init; }
    public uint MaxHeight { get; init; }
    public uint MaxFps { get; init; }
    public uint MaxBitrate { get; init; }
    public uint MaxFrameBytes { get; init; }
    public uint MaxAudioBitrate { get; init; }
    public uint MaxSharesPerChannel { get; init; }
    public bool Transcode { get; init; }
}

/// <summary>Server camera limits (neo.proto CameraConfig); absent = cameras off.</summary>
public sealed record CameraConfig
{
    public bool Enabled { get; init; }
    /// <summary>A camera's long side fits MaxWidth and its short side MaxHeight (either orientation).</summary>
    public uint MaxWidth { get; init; }
    public uint MaxHeight { get; init; }
    public uint MaxFps { get; init; }
    /// <summary>Video bits per second per camera (all its layers).</summary>
    public uint MaxBitrate { get; init; }
    public uint MaxFrameBytes { get; init; }
    public uint MaxCamerasPerChannel { get; init; }
    /// <summary>The server adds a transcoded low layer to cameras.</summary>
    public bool Transcode { get; init; }
}

/// <summary>Server limits and suggestions (neo.proto ServerConfig).</summary>
public sealed record ServerConfig
{
    public string ServerName { get; init; } = "";
    public uint MaxBandwidth { get; init; }
    public uint MaxUsers { get; init; }
    public uint TextMessageLength { get; init; }
    public uint MaxAttachmentBytes { get; init; }
    public uint MaxAvatarBytes { get; init; }
    public uint MaxCommentLength { get; init; }
    public uint InlineTextThreshold { get; init; }
    public bool AllowRecording { get; init; }
    public bool SuggestPositional { get; init; }
    public bool SuggestPushToTalk { get; init; }
    public uint MessageLimit { get; init; }
    public uint MessageBurst { get; init; }
    public uint PluginMessageLimit { get; init; }
    public uint PluginMessageBurst { get; init; }
    public uint MaxVoiceDatagram { get; init; }
    public uint ChannelNestingLimit { get; init; }
    public uint MaxListenersPerUser { get; init; }
    public bool RegisteredOnly { get; init; }
    public ScreenShareConfig ScreenShare { get; init; } = new();
    public CameraConfig Camera { get; init; } = new();
}

/// <summary>Why a session ended (neo.proto RemoveReason; declaration order = wire number).</summary>
public enum RemoveReason { Left, Kicked, Banned, Timeout, Replaced, Shutdown, SlowConsumer, ProtocolError }

public static class RemoveReasons
{
    /// <summary>neo.proto RemoveReason by number; unknown reads as Left.</summary>
    public static RemoveReason FromWire(int wire) =>
        wire >= 0 && wire <= (int)RemoveReason.ProtocolError ? (RemoveReason)wire : RemoveReason.Left;

    /// <summary>The web's name ("slow-consumer").</summary>
    public static string RawValue(this RemoveReason r) => r switch
    {
        RemoveReason.Left => "left",
        RemoveReason.Kicked => "kicked",
        RemoveReason.Banned => "banned",
        RemoveReason.Timeout => "timeout",
        RemoveReason.Replaced => "replaced",
        RemoveReason.Shutdown => "shutdown",
        RemoveReason.SlowConsumer => "slow-consumer",
        _ => "protocol-error",
    };
}

public sealed record TextMessage(
    /// <summary>Sender session (0 = the server).</summary>
    uint Actor,
    /// <summary>Markdown subset.</summary>
    string Message,
    ValueList<uint> Sessions = default,
    ValueList<uint> Channels = default,
    ValueList<uint> Trees = default,
    ValueList<ByteString> Attachments = default);

public enum ChatScope { Channel, Tree, Direct, System }

/// <summary>One rendered chat line (built by the app state from text events).</summary>
public sealed record ChatLine(
    string From,
    uint FromSession,
    string Text,
    ChatScope Scope,
    /// <summary>Ms since the epoch.</summary>
    double At,
    int Id = 0,
    uint? TargetId = null,
    ValueList<ByteString> Attachments = default,
    /// <summary>A system line holding the server's welcome text.</summary>
    bool Welcome = false,
    /// <summary>
    /// A direct line's conversation: the other party's ChatPeer.Key (their
    /// fingerprint), so the history survives the sessions a reconnect renumbers.
    /// </summary>
    string? Peer = null,
    /// <summary>A line you sent: never unread, whatever session you have after a reconnect.</summary>
    bool Outgoing = false);

/// <summary>Mumble's permission bit values (docs/protocol.md section 8).</summary>
public static class Perm
{
    public const uint None = 0x0;
    public const uint Write = 0x1;
    public const uint Traverse = 0x2;
    public const uint Enter = 0x4;
    public const uint Speak = 0x8;
    public const uint MuteDeafen = 0x10;
    public const uint Move = 0x20;
    public const uint MakeChannel = 0x40;
    public const uint LinkChannel = 0x80;
    public const uint Whisper = 0x100;
    public const uint TextMessage = 0x200;
    public const uint MakeTempChannel = 0x400;
    public const uint Listen = 0x800;
    public const uint ScreenShare = 0x1000;
    public const uint Camera = 0x2000;
    public const uint Kick = 0x10000;
    public const uint Ban = 0x20000;
    public const uint Register = 0x40000;
    public const uint SelfRegister = 0x80000;
    public const uint ResetUserContent = 0x100000;
    public const uint Cached = 0x8000000;

    /// <summary>Evaluated in the root channel regardless of the channel asked about.</summary>
    public const uint RootOnly = Kick | Ban | Register | SelfRegister | ResetUserContent;

    /// <summary>Everyone's permissions before any ACL applies.</summary>
    public const uint Defaults = Traverse | Enter | Speak | Whisper | TextMessage | MakeTempChannel | Listen | ScreenShare | Camera;

    /// <summary>Every grantable bit (Cached excluded).</summary>
    public const uint All = Write | Traverse | Enter | Speak | MuteDeafen | Move | MakeChannel | LinkChannel | Whisper
        | TextMessage | MakeTempChannel | Listen | ScreenShare | Camera | RootOnly;

    public static bool Has(uint mask, uint perm) => (mask & perm) == perm;
}

// ACLs, groups, moderation, registration

public sealed record Group(
    string Name,
    bool Inherited = false,
    bool Inherit = true,
    bool Inheritable = true,
    ValueList<uint> Add = default,
    ValueList<uint> Remove = default,
    ValueList<uint> InheritedMembers = default);

/// <summary>Exactly one of UserId / Group is set.</summary>
public sealed record AclEntry(
    bool ApplyHere = true,
    bool ApplySubs = true,
    bool Inherited = false,
    uint? UserId = null,
    /// <summary>Group expression, e.g. "admin", "~in", "!#token", "$fingerprint".</summary>
    string? Group = null,
    uint Grant = 0,
    uint Deny = 0);

public sealed record AclState(uint Channel, bool InheritAcls, ValueList<Group> Groups, ValueList<AclEntry> Acls);

public sealed record Ban(
    string Name,
    string Reason,
    /// <summary>Ms since epoch.</summary>
    double Start,
    /// <summary>Textual IPv4/IPv6 address; null = fingerprint-only ban.</summary>
    string? Address = null,
    /// <summary>Prefix length for Address (32 / 128 = one host).</summary>
    uint MaskBits = 0,
    string? Fingerprint = null,
    /// <summary>0 = permanent.</summary>
    uint DurationS = 0,
    string? BannedBy = null);

public sealed record RegisteredUser(
    uint UserId,
    string Name,
    uint LastChannel,
    uint KeyCount,
    /// <summary>Ms since epoch; null = never seen / online.</summary>
    double? LastSeen = null);

public sealed record PingStats(uint DgramRecv, uint DgramLost, uint DgramLate, uint DgramReordered, float RttMs, float RttVarMs);

/// <summary>QUIC (WebTransport), the WebSocket relay, or a classic Mumble client through the bridge.</summary>
public enum SessionTransport { Quic, Relay, Classic }

/// <summary>UserStats.fromServer in Swift: what the server measured of the session.</summary>
public sealed record UserStatsFromServer(uint DgramRecv, uint DgramLost, uint QuicRttUs);

public sealed record UserStats(
    uint Session,
    string Fingerprint,
    string ClientName,
    string ClientVersion,
    string Os,
    uint OnlineSecs,
    uint IdleSecs,
    /// <summary>Bits per second.</summary>
    uint Bandwidth,
    bool Registered,
    /// <summary>Textual address; only with Ban permission.</summary>
    string? Address = null,
    PingStats? FromClient = null,
    UserStatsFromServer? FromServer = null,
    SessionTransport? Transport = null);

public sealed record PluginData(uint Sender, string DataId, ByteString Data);

/// <summary>An account link code; ExpiresAt is ms since epoch.</summary>
public sealed record KeyLinkCode(string Code, double ExpiresAt);

// Server events (what the engine emits after mapping)

/// <summary>The 'sync' snapshot: the world after a (re)connect.</summary>
public sealed record SyncSnapshot(
    /// <summary>Your session id.</summary>
    uint Session,
    string WelcomeText,
    uint RootPermissions,
    ServerConfig Config,
    /// <summary>Parents before children.</summary>
    ValueList<Channel> Channels,
    ValueList<User> Users,
    ulong Version);

/// <summary>
/// Everything the server tells the UI. Version is the delta's state_version
/// (strictly increasing; the reducer drops stale ones).
/// </summary>
public abstract record ServerEvent
{
    private ServerEvent() { }

    public sealed record Sync(SyncSnapshot Snapshot) : ServerEvent;

    /// <summary>
    /// The complete configuration again after an admin changed a setting:
    /// WelcomeText set when it changed ("" = none now).
    /// </summary>
    public sealed record Config(ServerConfig Value, string? WelcomeText, uint? Actor) : ServerEvent;

    public sealed record ChannelState(ChannelDelta Delta, uint Actor, ulong Version) : ServerEvent;
    public sealed record ChannelRemoved(uint Channel, uint Actor, ulong Version) : ServerEvent;

    /// <summary>A session seen for the first time is a join and carries every field.</summary>
    public sealed record UserState(UserDelta Delta, uint Actor, ulong Version) : ServerEvent;

    public sealed record UserRemoved(uint Session, RemoveReason Reason, uint Actor, string Message, ulong Version) : ServerEvent;
    public sealed record Text(TextMessage Message) : ServerEvent;
    public sealed record Permission(uint Channel, uint Permissions, bool Flush) : ServerEvent;
    public sealed record Acl(AclState State) : ServerEvent;
    public sealed record QueryUsers(ValueList<uint> Ids, ValueList<string> Names) : ServerEvent;
    public sealed record BanList(ValueList<Ban> Bans) : ServerEvent;
    public sealed record UserList(ValueList<RegisteredUser> Users) : ServerEvent;
    public sealed record UserStats(global::Neo.Core.UserStats Stats) : ServerEvent;
    public sealed record PluginData(global::Neo.Core.PluginData Data) : ServerEvent;
    public sealed record KeyLinkCode(global::Neo.Core.KeyLinkCode Code) : ServerEvent;
    public sealed record Keys(ValueList<string> Fingerprints) : ServerEvent;
    public sealed record ScreenShareStarted(uint ShareId) : ServerEvent;
    public sealed record KeyframeRequest(uint ShareId, uint Layer) : ServerEvent;
}
