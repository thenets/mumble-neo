// neo.proto -> the app's types: ServerMessage -> ServerEvent. A port of
// macos/Sources/NeoKit/Mapping.swift (the server half of
// web/src/engine/mapping.ts, plus the snapshot assembly the web's
// net/session.ts does while syncing: here Go forwards every ServerMessage, so
// C# collects the snapshot itself, SyncAssembler).

using System.Globalization;
using Google.Protobuf;
using Pb = Neo.V1;

namespace Neo.Core;

/// <summary>Ban and stats addresses: 4 or 16 bytes &lt;-&gt; text.</summary>
public static class AddressText
{
    /// <summary>4 or 16 address bytes -> text; IPv4-mapped IPv6 prints as IPv4.</summary>
    public static string? Text(ByteString b)
    {
        var a = b.ToByteArray();
        if (a.Length == 4) return string.Join(".", a);
        if (a.Length != 16) return null;
        if (a.Take(10).All(x => x == 0) && a[10] == 0xff && a[11] == 0xff)
        {
            return string.Join(".", a.Skip(12));
        }
        var groups = new int[8];
        for (var g = 0; g < 8; g++) groups[g] = a[g * 2] << 8 | a[g * 2 + 1];
        // Compress the longest run of zero groups (RFC 5952).
        var best = -1;
        var bestLen = 0;
        var i = 0;
        while (i < 8)
        {
            if (groups[i] != 0)
            {
                i++;
                continue;
            }
            var j = i;
            while (j < 8 && groups[j] == 0) j++;
            if (j - i > bestLen && j - i > 1)
            {
                best = i;
                bestLen = j - i;
            }
            i = j;
        }
        var hex = groups.Select(x => x.ToString("x", CultureInfo.InvariantCulture)).ToArray();
        if (best < 0) return string.Join(":", hex);
        return string.Join(":", hex[..best]) + "::" + string.Join(":", hex[(best + bestLen)..]);
    }

    /// <summary>Text -> 4 or 16 bytes; empty for anything unparsable.</summary>
    public static ByteString Bytes(string? s)
    {
        if (string.IsNullOrEmpty(s)) return ByteString.Empty;
        var v4 = s.Split('.');
        if (v4.Length == 4 && v4.All(p => p.Length is >= 1 and <= 3 && p.All(char.IsAsciiDigit)))
        {
            var parts = v4.Select(p => int.Parse(p, CultureInfo.InvariantCulture)).ToArray();
            return parts.All(x => x <= 255) ? ByteString.CopyFrom(parts.Select(x => (byte)x).ToArray()) : ByteString.Empty;
        }
        if (!s.Contains(':')) return ByteString.Empty;
        var head = s;
        var tail = "";
        var dbl = s.IndexOf("::", StringComparison.Ordinal);
        if (dbl >= 0)
        {
            head = s[..dbl];
            tail = s[(dbl + 2)..];
        }
        static string[] Parse(string p) => p.Length == 0 ? [] : p.Split(':');
        var h = Parse(head);
        var t = Parse(tail);
        var fill = 8 - h.Length - t.Length;
        if (fill < 0 || (dbl < 0 && fill != 0)) return ByteString.Empty;
        var groups = h.Concat(Enumerable.Repeat("0", fill)).Concat(t).ToArray();
        var output = new byte[16];
        for (var i = 0; i < groups.Length; i++)
        {
            var g = groups[i];
            if (g.Length is < 1 or > 4 || !g.All(char.IsAsciiHexDigit)) return ByteString.Empty;
            var n = ushort.Parse(g, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture);
            output[i * 2] = (byte)(n >> 8);
            output[i * 2 + 1] = (byte)(n & 0xff);
        }
        return ByteString.CopyFrom(output);
    }
}

public static class Mapping
{
    internal static double MsFromUnix(long s) => s * 1000.0;

    internal static ByteString? NonEmpty(ByteString d) => d.IsEmpty ? null : d;

    internal static ValueList<T>? NonEmptyList<T>(IReadOnlyCollection<T> f) => f.Count > 0 ? f.ToValueList() : default(ValueList<T>?);

    internal static ValueMap<uint, float>? NonEmptyMap(IDictionary<uint, float> m) => m.Count > 0 ? m.ToValueMap() : default(ValueMap<uint, float>?);

    public static ServerConfig ServerConfig(Pb.ServerConfig c)
    {
        var o = new ServerConfig
        {
            ServerName = c.ServerName,
            MaxBandwidth = c.MaxBandwidth,
            MaxUsers = c.MaxUsers,
            TextMessageLength = c.TextMessageLength,
            MaxAttachmentBytes = c.MaxAttachmentBytes,
            MaxAvatarBytes = c.MaxAvatarBytes,
            MaxCommentLength = c.MaxCommentLength,
            InlineTextThreshold = c.InlineTextThreshold,
            AllowRecording = c.AllowRecording,
            SuggestPositional = c.SuggestPositional,
            SuggestPushToTalk = c.SuggestPushToTalk,
            MessageLimit = c.MessageLimit,
            MessageBurst = c.MessageBurst,
            PluginMessageLimit = c.PluginMessageLimit,
            PluginMessageBurst = c.PluginMessageBurst,
            MaxVoiceDatagram = c.MaxVoiceDatagram,
            ChannelNestingLimit = c.ChannelNestingLimit,
            MaxListenersPerUser = c.MaxListenersPerUser,
            RegisteredOnly = c.RegisteredOnly,
        };
        if (c.ScreenShare is { } s)
        {
            o = o with
            {
                ScreenShare = new ScreenShareConfig
                {
                    Enabled = s.Enabled,
                    MaxWidth = s.MaxWidth,
                    MaxHeight = s.MaxHeight,
                    MaxFps = s.MaxFps,
                    MaxBitrate = s.MaxBitrate,
                    MaxFrameBytes = s.MaxFrameBytes,
                    MaxAudioBitrate = s.MaxAudioBitrate,
                    MaxSharesPerChannel = s.MaxSharesPerChannel,
                    Transcode = s.Transcode,
                },
            };
        }
        if (c.Camera is { } cam)
        {
            o = o with
            {
                Camera = new CameraConfig
                {
                    Enabled = cam.Enabled,
                    MaxWidth = cam.MaxWidth,
                    MaxHeight = cam.MaxHeight,
                    MaxFps = cam.MaxFps,
                    MaxBitrate = cam.MaxBitrate,
                    MaxFrameBytes = cam.MaxFrameBytes,
                    MaxCamerasPerChannel = cam.MaxCamerasPerChannel,
                    Transcode = cam.Transcode,
                },
            };
        }
        return o;
    }

    /// <summary>UserState.camera: share_id 0 means the camera ended.</summary>
    public static CameraInfo? CameraInfo(Pb.CameraInfo c)
    {
        if (c.ShareId == 0) return null;
        ValueList<ScreenShareLayer> layers = c.Layers.Count == 0
            ? [new ScreenShareLayer(c.Width, c.Height, 0)]
            : c.Layers.Select(l => new ScreenShareLayer(l.Width, l.Height, l.Bitrate, l.Transcoded)).ToValueList();
        return new CameraInfo(c.ShareId, c.Codec, c.Width, c.Height, c.Framerate, layers, Math.Max(1, Math.Min(3, c.TemporalLayers)));
    }

    /// <summary>UserState.screen_share: share_id 0 means the share ended.</summary>
    public static ScreenShareInfo? ScreenShareInfo(Pb.ScreenShareInfo s)
    {
        if (s.ShareId == 0) return null;
        ValueList<ScreenShareLayer> layers = s.Layers.Count == 0
            ? [new ScreenShareLayer(s.Width, s.Height, 0)]
            : s.Layers.Select(l => new ScreenShareLayer(l.Width, l.Height, l.Bitrate, l.Transcoded)).ToValueList();
        return new ScreenShareInfo(
            s.ShareId, s.Codec, s.Width, s.Height, s.Framerate, s.HasAudio, s.AudioChannels, layers,
            Math.Max(1, Math.Min(3, s.TemporalLayers)));
    }

    /// <summary>A ChannelState delta: only the fields present on the wire.</summary>
    public static ChannelDelta ChannelDelta(Pb.ChannelState c) => new(
        c.ChannelId,
        Parent: c.HasParent ? c.Parent : null,
        Name: c.HasName ? c.Name : null,
        Description: c.HasDescription ? c.Description : null,
        DescriptionHash: c.HasDescriptionHash ? c.DescriptionHash : null,
        Position: c.HasPosition ? c.Position : null,
        Temporary: c.HasTemporary ? c.Temporary : null,
        MaxUsers: c.HasMaxUsers ? c.MaxUsers : null,
        Links: NonEmptyList(c.Links),
        LinksAdd: NonEmptyList(c.LinksAdd),
        LinksRemove: NonEmptyList(c.LinksRemove),
        CanEnter: c.HasCanEnter ? c.CanEnter : null,
        EnterRestricted: c.HasEnterRestricted ? c.EnterRestricted : null);

    /// <summary>A complete Channel from a snapshot ChannelState (missing fields defaulted).</summary>
    public static Channel ChannelFull(Pb.ChannelState c) => new(
        c.ChannelId,
        Parent: c.ChannelId == Channel.RootId ? null : (c.HasParent ? c.Parent : Channel.RootId),
        Name: c.HasName ? c.Name : "",
        Description: c.HasDescription && c.Description.Length > 0 ? c.Description : null,
        DescriptionHash: NonEmpty(c.DescriptionHash),
        Position: c.HasPosition ? c.Position : 0,
        Temporary: c.HasTemporary && c.Temporary,
        MaxUsers: c.HasMaxUsers ? c.MaxUsers : 0,
        Links: c.Links.ToValueList(),
        CanEnter: !c.HasCanEnter || c.CanEnter,
        EnterRestricted: c.HasEnterRestricted && c.EnterRestricted);

    /// <summary>A UserState delta: only the fields present on the wire.</summary>
    public static UserDelta UserDelta(Pb.UserState u) => new(
        u.Session,
        UserId: u.HasUserId ? u.UserId : null,
        Name: u.HasName ? u.Name : null,
        Channel: u.HasChannelId ? u.ChannelId : null,
        Mute: u.HasMute ? u.Mute : null,
        Deaf: u.HasDeaf ? u.Deaf : null,
        Suppress: u.HasSuppress ? u.Suppress : null,
        SelfMute: u.HasSelfMute ? u.SelfMute : null,
        SelfDeaf: u.HasSelfDeaf ? u.SelfDeaf : null,
        PrioritySpeaker: u.HasPrioritySpeaker ? u.PrioritySpeaker : null,
        Recording: u.HasRecording ? u.Recording : null,
        ScreenShare: u.ScreenShare is { } ss ? Optional.Some(ScreenShareInfo(ss)) : default,
        Comment: u.HasComment ? u.Comment : null,
        CommentHash: u.HasCommentHash ? u.CommentHash : null,
        AvatarHash: u.HasAvatarHash ? u.AvatarHash : null,
        Fingerprint: u.HasFingerprint ? u.Fingerprint : null,
        // Set on the join (never in a later delta); only true is kept.
        Bridged: u.Bridged ? true : null,
        Listening: NonEmptyList(u.Listening),
        ListeningAdd: NonEmptyList(u.ListeningAdd),
        ListeningRemove: NonEmptyList(u.ListeningRemove),
        ListeningVolume: NonEmptyMap(u.ListeningVolume),
        PluginIdentity: u.HasPluginIdentity ? u.PluginIdentity : null,
        Camera: u.Camera is { } cam ? Optional.Some(CameraInfo(cam)) : default);

    /// <summary>A complete User from a snapshot UserState (missing fields defaulted).</summary>
    public static User UserFull(Pb.UserState u) => new(
        u.Session,
        UserId: u.HasUserId ? u.UserId : null,
        Name: u.HasName ? u.Name : "",
        Channel: u.HasChannelId ? u.ChannelId : Channel.RootId,
        Mute: u.Mute,
        Deaf: u.Deaf,
        Suppress: u.Suppress,
        SelfMute: u.SelfMute,
        SelfDeaf: u.SelfDeaf,
        PrioritySpeaker: u.PrioritySpeaker,
        Recording: u.Recording,
        ScreenShare: u.ScreenShare is { } ss ? ScreenShareInfo(ss) : null,
        Comment: u.HasComment && u.Comment.Length > 0 ? u.Comment : null,
        CommentHash: NonEmpty(u.CommentHash),
        AvatarHash: NonEmpty(u.AvatarHash),
        Fingerprint: u.HasFingerprint ? u.Fingerprint : null,
        Bridged: u.Bridged,
        Listening: u.Listening.ToValueList(),
        ListeningVolume: NonEmptyMap(u.ListeningVolume),
        PluginIdentity: u.HasPluginIdentity && u.PluginIdentity.Length > 0 ? u.PluginIdentity : null,
        Camera: u.Camera is { } cam ? CameraInfo(cam) : null);

    public static TextMessage TextMessage(Pb.TextMessage t) => new(
        t.Actor, t.Message, Sessions: t.Sessions.ToValueList(), Channels: t.ChannelIds.ToValueList(),
        Trees: t.TreeIds.ToValueList(), Attachments: t.Attachments.ToValueList());

    public static Group Group(Pb.Group g) => new(
        g.Name, g.Inherited, g.Inherit, g.Inheritable, g.Add.ToValueList(), g.Remove.ToValueList(),
        g.InheritedMembers.ToValueList());

    public static AclEntry AclEntry(Pb.AclEntry a) => new(
        a.ApplyHere, a.ApplySubs, a.Inherited,
        UserId: a.HasUserId ? a.UserId : null, Group: a.HasGroup ? a.Group : null,
        Grant: CommandMapping.PermFromWire(a.Grant), Deny: CommandMapping.PermFromWire(a.Deny));

    public static AclState AclState(Pb.AclState a) => new(
        a.ChannelId, a.InheritAcls, a.Groups.Select(Group).ToValueList(), a.Acls.Select(AclEntry).ToValueList());

    public static Ban Ban(Pb.Ban b) => new(
        b.Name, b.Reason, MsFromUnix(b.StartUnix),
        Address: AddressText.Text(b.Address), MaskBits: b.MaskBits,
        Fingerprint: b.Fingerprint.Length == 0 ? null : b.Fingerprint, DurationS: b.DurationS,
        BannedBy: b.BannedBy.Length == 0 ? null : b.BannedBy);

    public static RegisteredUser RegisteredUser(Pb.UserList.Types.Entry e) => new(
        e.UserId, e.Name, e.LastChannel, e.KeyCount, LastSeen: e.LastSeenUnix != 0 ? MsFromUnix(e.LastSeenUnix) : null);

    public static SessionTransport? SessionTransport(Pb.SessionTransport t) => t switch
    {
        Pb.SessionTransport.Quic => Core.SessionTransport.Quic,
        Pb.SessionTransport.Relay => Core.SessionTransport.Relay,
        Pb.SessionTransport.Classic => Core.SessionTransport.Classic,
        _ => null,
    };

    public static UserStats UserStats(Pb.UserStats s) => new(
        s.Session, s.Fingerprint, s.ClientName, s.ClientVersion, s.Os, s.OnlineSecs, s.IdleSecs, s.Bandwidth,
        s.Registered,
        Address: AddressText.Text(s.Address),
        FromClient: s.FromClient is { } c
            ? new PingStats(c.DgramRecv, c.DgramLost, c.DgramLate, c.DgramReordered, c.RttMs, c.RttVarMs)
            : null,
        FromServer: s.FromServer is { } p ? new UserStatsFromServer(p.DgramRecv, p.DgramLost, p.QuicRttUs) : null,
        Transport: SessionTransport(s.Transport));

    /// <summary>
    /// A ServerMessage after the snapshot as a ServerEvent; null for the
    /// core's own traffic (handshake, Pong, Result, ServerSync) and replies
    /// that are not events (ServerStatus).
    /// </summary>
    public static ServerEvent? ServerEvent(Pb.ServerMessage m)
    {
        var version = m.StateVersion;
        return m.MsgCase switch
        {
            Pb.ServerMessage.MsgOneofCase.ServerConfig => new ServerEvent.Config(
                ServerConfig(m.ServerConfig), m.ServerConfig.HasWelcomeText ? m.ServerConfig.WelcomeText : null,
                m.ServerConfig.Actor != 0 ? m.ServerConfig.Actor : null),
            Pb.ServerMessage.MsgOneofCase.ChannelState => new ServerEvent.ChannelState(
                ChannelDelta(m.ChannelState), m.ChannelState.Actor, version),
            Pb.ServerMessage.MsgOneofCase.ChannelRemoved => new ServerEvent.ChannelRemoved(
                m.ChannelRemoved.ChannelId, m.ChannelRemoved.Actor, version),
            Pb.ServerMessage.MsgOneofCase.UserState => new ServerEvent.UserState(
                UserDelta(m.UserState), m.UserState.Actor, version),
            Pb.ServerMessage.MsgOneofCase.UserRemoved => new ServerEvent.UserRemoved(
                m.UserRemoved.Session, RemoveReasons.FromWire((int)m.UserRemoved.Reason), m.UserRemoved.Actor,
                m.UserRemoved.Message, version),
            Pb.ServerMessage.MsgOneofCase.Text => new ServerEvent.Text(TextMessage(m.Text)),
            Pb.ServerMessage.MsgOneofCase.Permission => new ServerEvent.Permission(
                m.Permission.ChannelId, CommandMapping.PermFromWire(m.Permission.Permissions), m.Permission.Flush),
            Pb.ServerMessage.MsgOneofCase.Acl => new ServerEvent.Acl(AclState(m.Acl)),
            Pb.ServerMessage.MsgOneofCase.QueryUsers => new ServerEvent.QueryUsers(
                m.QueryUsers.Ids.ToValueList(), m.QueryUsers.Names.ToValueList()),
            Pb.ServerMessage.MsgOneofCase.BanList => new ServerEvent.BanList(m.BanList.Bans.Select(Ban).ToValueList()),
            Pb.ServerMessage.MsgOneofCase.UserList => new ServerEvent.UserList(
                m.UserList.Users.Select(RegisteredUser).ToValueList()),
            Pb.ServerMessage.MsgOneofCase.UserStats => new ServerEvent.UserStats(UserStats(m.UserStats)),
            Pb.ServerMessage.MsgOneofCase.PluginData => new ServerEvent.PluginData(
                new PluginData(m.PluginData.Sender, m.PluginData.DataId, m.PluginData.Data)),
            Pb.ServerMessage.MsgOneofCase.KeyLinkCode => new ServerEvent.KeyLinkCode(
                new KeyLinkCode(m.KeyLinkCode.Code, MsFromUnix(m.KeyLinkCode.ExpiresUnix))),
            Pb.ServerMessage.MsgOneofCase.Keys => new ServerEvent.Keys(m.Keys.Fingerprints.ToValueList()),
            Pb.ServerMessage.MsgOneofCase.ScreenShareStarted => new ServerEvent.ScreenShareStarted(
                m.ScreenShareStarted.ShareId),
            Pb.ServerMessage.MsgOneofCase.KeyframeRequest => new ServerEvent.KeyframeRequest(
                m.KeyframeRequest.ShareId, m.KeyframeRequest.Layer),
            _ => null,
        };
    }
}

/// <summary>
/// Builds the 'sync' event from the messages of a connection's sync phase
/// (ServerConfig, ChannelState..., UserState..., ServerSync), then maps the
/// rest one by one. LiveEngine feeds it every forwarded ServerMessage and
/// calls Reset() when a new connection attempt starts.
/// </summary>
public sealed class SyncAssembler
{
    private Pb.ServerConfig? _config;
    private List<Pb.ChannelState> _channels = [];
    private List<Pb.UserState> _users = [];
    private List<Pb.ServerMessage> _held = [];

    public bool Synced { get; private set; }

    /// <summary>A new connection attempt: forget any partial snapshot.</summary>
    public void Reset()
    {
        _config = null;
        _channels = [];
        _users = [];
        _held = [];
        Synced = false;
    }

    /// <summary>
    /// The events this message produces: none while the snapshot is being
    /// collected, the sync (plus anything held meanwhile) when ServerSync
    /// arrives, then one event per message.
    /// </summary>
    public IReadOnlyList<ServerEvent> Feed(Pb.ServerMessage m)
    {
        if (Synced) return Mapping.ServerEvent(m) is { } e ? [e] : [];
        switch (m.MsgCase)
        {
            case Pb.ServerMessage.MsgOneofCase.ServerConfig:
                _config = m.ServerConfig;
                break;
            case Pb.ServerMessage.MsgOneofCase.ChannelState:
                _channels.Add(m.ChannelState);
                break;
            case Pb.ServerMessage.MsgOneofCase.UserState:
                _users.Add(m.UserState);
                break;
            case Pb.ServerMessage.MsgOneofCase.ServerSync:
            {
                var s = m.ServerSync;
                var snap = new SyncSnapshot(
                    s.Session, s.WelcomeText, CommandMapping.PermFromWire(s.RootPermissions),
                    _config is { } c ? Mapping.ServerConfig(c) : new ServerConfig(),
                    _channels.Select(Mapping.ChannelFull).ToValueList(), _users.Select(Mapping.UserFull).ToValueList(),
                    m.StateVersion);
                var rest = _held.Select(Mapping.ServerEvent).OfType<ServerEvent>();
                List<ServerEvent> output = [new ServerEvent.Sync(snap), .. rest];
                Reset();
                Synced = true;
                return output;
            }
            default:
                _held.Add(m);
                break;
        }
        return [];
    }
}
