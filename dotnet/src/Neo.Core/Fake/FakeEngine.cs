// A scripted, in-memory engine so the UI can be built and tested without a
// server. A port of macos/Sources/NeoKit/Fake/FakeEngine.swift
// (web/src/contracts/fakeEngine.ts, without screen-share video and blobs):
// Connect() walks the connection phases, emits a snapshot (a small channel
// tree with a few users), then ambient deltas (people talking, one joining and
// leaving, a chat line). Commands are applied to the fake state and answered
// like the server would, including the typed replies of the admin requests.
//
// Frank, in Gaming, is a classic Mumble client (User.Bridged), so the Classic
// badge and the not-end-to-end-encrypted warning can be seen there.
//
// Time comes from an IFakeScheduler: ManualScheduler in tests (deterministic,
// no sleeps), RealScheduler in the app. Single-threaded, like the Mac's
// @MainActor original: use it from the thread its scheduler calls back on.

using System.Globalization;
using System.Text;
using Google.Protobuf;
using Pb = Neo.V1;

namespace Neo.Core;

public sealed record FakeEngineOptions
{
    /// <summary>Delay between connection phases, ms.</summary>
    public double PhaseDelayMs { get; init; } = 120;

    /// <summary>Run the ambient script after sync.</summary>
    public bool Script { get; init; } = true;

    /// <summary>Fail every connect with this error instead of syncing.</summary>
    public ClientError? FailWith { get; init; }

    /// <summary>Reject names already used by fake users with name-taken.</summary>
    public bool EnforceUniqueNames { get; init; } = true;

    /// <summary>Stop each attempt on an untrusted certificate until Connect() brings this pin.</summary>
    public string? RequirePin { get; init; }

    /// <summary>More users with a camera on in the Lobby (the camera grid scenario).</summary>
    public int ExtraCameras { get; init; }

    /// <summary>Synthetic camera pictures per second to the camera sink (0: none).</summary>
    public double CameraFps { get; init; } = 10;
}

public sealed partial class FakeEngine : IEngine
{
    public const uint SelfSession = 1;
    public const string Welcome = "**Welcome** to the fake server. Nothing here is real.";
    public static readonly string Fingerprint = new string('f', 16) + string.Concat(Enumerable.Repeat("0123456789abcdef", 3));

    /// <summary>When the fake identity was "created".</summary>
    public const double KeyCreated = 1_793_016_000_000;

    /// <summary>The fake server's certificate (the TOFU scenario).</summary>
    public const string CertFingerprint =
        "5e:4c:9a:1b:77:20:d3:0f:8e:aa:61:42:c7:19:fe:03:b2:6d:58:94:e1:3a:0c:7f:28:b5:d6:49:91:ee:12:3c";

    public static ServerConfig Config => new()
    {
        ServerName = "Fake Neo",
        MaxBandwidth = 72000,
        MaxUsers = 100,
        TextMessageLength = 5000,
        MaxAttachmentBytes = 4 << 20,
        MaxAvatarBytes = 128 << 10,
        MaxCommentLength = 5000,
        InlineTextThreshold = 128,
        MessageLimit = 1,
        MessageBurst = 5,
        PluginMessageLimit = 4,
        PluginMessageBurst = 15,
        MaxVoiceDatagram = 1000,
        ChannelNestingLimit = 10,
        ScreenShare = new ScreenShareConfig
        {
            Enabled = true,
            MaxWidth = 1920,
            MaxHeight = 1080,
            MaxFps = 30,
            MaxBitrate = 4_000_000,
            MaxFrameBytes = 1 << 20,
            MaxAudioBitrate = 128_000,
            MaxSharesPerChannel = 2,
        },
        Camera = new CameraConfig
        {
            Enabled = true,
            MaxWidth = 1280,
            MaxHeight = 720,
            MaxFps = 30,
            MaxBitrate = 2_500_000,
            MaxFrameBytes = 1 << 20,
            MaxCamerasPerChannel = 12,
        },
    };

    /// <summary>The scripted world, parents before children.</summary>
    public static List<Channel> Channels() =>
    [
        new(Channel.RootId, null, "Root", Description: "Welcome to the fake server."),
        new(1, Channel.RootId, "Lobby", Description: "Say hi.", Position: 0),
        new(2, Channel.RootId, "Gaming", Position: 1, Links: [4]),
        new(3, 2, "AFK", Position: 0, EnterRestricted: true),
        new(4, Channel.RootId, "Music", Position: 2, MaxUsers: 5, Links: [2]),
        new(5, Channel.RootId, "Admins", Position: 3, CanEnter: false, EnterRestricted: true),
    ];

    /// <summary>A share as the server announces it.</summary>
    public static ScreenShareInfo Share(uint shareId, bool audio, uint width = 1280, uint height = 720) => new(
        shareId, "vp09.00.10.08", width, height, 30, audio, audio ? 2u : 0u,
        [new ScreenShareLayer(width, height, 4_000_000)], 3);

    internal static User MakeUser(uint session, string name, uint channel)
    {
        var hex = session.ToString("x", CultureInfo.InvariantCulture);
        return new User(session, name, channel, Fingerprint: new string('a', 64 - hex.Length) + hex);
    }

    public static List<User> Users(string selfName) =>
    [
        MakeUser(SelfSession, selfName, 1) with { Fingerprint = Fingerprint },
        MakeUser(2, "Alice", 1) with
        {
            UserId = 1,
            Comment = "Usually around in the evening.",
            ScreenShare = Share(101, audio: true),
            Camera = CameraOf(201),
        },
        MakeUser(3, "Bob", 1) with { SelfMute = true },
        MakeUser(4, "Carol", 2) with
        {
            UserId = 2,
            PrioritySpeaker = true,
            ScreenShare = Share(102, audio: false, width: 1920, height: 1080),
            Camera = CameraOf(202, 640, 360),
        },
        MakeUser(5, "Dave", 3) with { SelfDeaf = true, SelfMute = true },
        // A classic Mumble client behind the server's bridge.
        MakeUser(6, "Frank", 2) with { Bridged = true },
    ];

    public FakeEngineOptions Options { get; }
    public IFakeScheduler Scheduler { get; }
    private readonly EngineEventHub _hub = new();
    private readonly HashSet<int> _timers = [];
    public ConnectionStatus Status { get; private set; } = new ConnectionStatus.Idle();
    public MicStatus MicStatus { get; private set; } = MicStatus.Off;
    private ulong _version;
    private Dictionary<uint, Channel> _channelMap = [];
    private Dictionary<uint, User> _userMap = [];
    private uint _nextChannel = 100;
    private uint _nextSession = 10;
    private uint _nextUserId = 10;
    private readonly HashSet<uint> _talkingSet = [];
    private List<RegisteredUser> _registered = [];
    private List<Ban> _bans = [];
    private readonly Dictionary<uint, AclState> _acls = [];
    private readonly List<string> _keys = [Fingerprint];
    private List<string> _tokens = [];
    private ServerConfig _serverConfig = Config;
    private string _welcomeText = Welcome;
    private TransportPath _path = TransportPath.Quic;
    public GateConfig Gate { get; private set; } = new();
    public CaptureConfig Capture { get; private set; } = new();
    public TransmitState Transmit { get; private set; } = new();
    private readonly Dictionary<uint, LocalUserSettings> _local = [];
    public IReadOnlyDictionary<uint, LocalUserSettings> Local => _local;
    public DeviceSettings Devices { get; private set; } = new();
    public PlayoutSettings Playout { get; private set; } = new();
    private int _scriptStep;
    private int _framesEncoded;
    private bool _disposed;
    private Action? _pendingRetry;
    private readonly List<string> _sentTexts = [];
    private readonly List<ClientCommand> _sentCommands = [];

    /// <summary>The text messages you sent, in order (tests).</summary>
    public IReadOnlyList<string> SentTexts => _sentTexts;

    /// <summary>Every command sent, in order (tests).</summary>
    public IReadOnlyList<ClientCommand> SentCommands => _sentCommands;

    public FakeEngine(FakeEngineOptions? options = null, IFakeScheduler? scheduler = null)
    {
        Options = options ?? new FakeEngineOptions();
        Scheduler = scheduler ?? new RealScheduler();
    }

    // Engine: connection

    public void Connect(ConnectOptions o)
    {
        if (_disposed) return;
        if (Status is not (ConnectionStatus.Idle or ConnectionStatus.Reconnecting)) return;
        var name = o.Name.Trim();
        if (Status is ConnectionStatus.Idle) _tokens = [.. o.Tokens];
        _path = o.Transport ?? TransportPath.Quic;
        Func<int, ConnectionStatus>[] phases =
        [
            a => new ConnectionStatus.FetchingInfo(a), a => new ConnectionStatus.Connecting(a),
            a => new ConnectionStatus.Authenticating(a), a => new ConnectionStatus.Syncing(a),
        ];
        var d = Options.PhaseDelayMs;
        if (Options.RequirePin is { } pin && o.PinnedCert != pin)
        {
            Later(0, () => SetStatus(new ConnectionStatus.FetchingInfo(1)));
            Later(d, () =>
            {
                _hub.Emit(new EngineEvent.UntrustedCert(new UntrustedCert(o.Address, pin)));
                SetStatus(new ConnectionStatus.Idle(new ClientError(
                    ErrorCode.CertUntrusted, "The server's certificate is not trusted.", false, ClientErrorField.Address)));
            });
            return;
        }
        for (var i = 0; i < phases.Length; i++)
        {
            var phase = phases[i];
            Later(i * d, () => SetStatus(phase(1)));
        }
        Later(phases.Length * d, () =>
        {
            if ((Options.FailWith ?? ValidateJoin(name)) is { } error)
            {
                SetStatus(new ConnectionStatus.Idle(error));
                return;
            }
            Sync(name, o.LastChannel);
        });
    }

    public void Disconnect()
    {
        ClearTimers();
        CameraDisconnected();
        _talkingSet.Clear();
        _pendingRetry = null;
        SetStatus(new ConnectionStatus.Idle());
        if (MicStatus.State != MicState.Off) SetMic(MicStatus.Off);
    }

    public void RetryNow() => _pendingRetry?.Invoke();

    public void Dispose()
    {
        Disconnect();
        _disposed = true;
        _hub.RemoveAll();
    }

    public EngineSubscription Subscribe(Action<EngineEvent> handler) => _hub.Subscribe(handler);

    public Task<IdentityInfo?> IdentityAsync() => Task.FromResult<IdentityInfo?>(new IdentityInfo(Fingerprint, KeyCreated));

    // Engine: microphone (simulated)

    public void RetryMic()
    {
        if (Status is ConnectionStatus.Connected) OpenMic();
    }

    private void OpenMic()
    {
        SetMic(new MicStatus(MicState.Opening));
        Later(30, () => SetMic(new MicStatus(MicState.Open)));
    }

    private void SetMic(MicStatus m)
    {
        MicStatus = m;
        _hub.Emit(new EngineEvent.Mic(m));
    }

    // Engine: requests

    public Task<CommandResult> SendAsync(ClientCommand command) => Task.FromResult(SendNow(command));

    /// <summary>SendAsync() without the Task (tests and the scenarios).</summary>
    public CommandResult SendNow(ClientCommand command)
    {
        if (Status is not ConnectionStatus.Connected)
        {
            return CommandResult.Fail(new CommandError(ResultCode.Disconnected, "not connected"));
        }
        _sentCommands.Add(command);
        return Apply(command);
    }

    private static CommandResult Fail(ResultCode code, string message) => CommandResult.Fail(new CommandError(code, message));

    private static CommandResult Denied(uint perm, string name, uint channel) =>
        CommandResult.Fail(new CommandError(ResultCode.PermissionDenied, $"permission denied: {name}", perm, channel));

    private static uint OrSelf(uint? session) => session is { } s && s != 0 ? s : SelfSession;

    private static bool AllowedInChannelName(Rune r)
    {
        if (" -=#[]{}()@|_".Contains(r.ToString(), StringComparison.Ordinal)) return true;
        // Swift's CharacterSet.alphanumerics: letters, marks and numbers.
        return Rune.GetUnicodeCategory(r) switch
        {
            UnicodeCategory.UppercaseLetter or UnicodeCategory.LowercaseLetter or UnicodeCategory.TitlecaseLetter
                or UnicodeCategory.ModifierLetter or UnicodeCategory.OtherLetter or UnicodeCategory.NonSpacingMark
                or UnicodeCategory.SpacingCombiningMark or UnicodeCategory.EnclosingMark
                or UnicodeCategory.DecimalDigitNumber or UnicodeCategory.LetterNumber
                or UnicodeCategory.OtherNumber => true,
            _ => false,
        };
    }

    /// <summary>Swift's trimmingCharacters(in: .whitespaces).isEmpty: only spaces and tabs (newlines count).</summary>
    private static bool IsBlank(string s) =>
        s.All(c => c == '\t' || CharUnicodeInfo.GetUnicodeCategory(c) == UnicodeCategory.SpaceSeparator);

    private CommandResult Apply(ClientCommand cmd)
    {
        const uint me = SelfSession;
        switch (cmd)
        {
            case ClientCommand.UserState(var c):
            {
                var target = OrSelf(c.Session);
                if (!_userMap.ContainsKey(target)) return Fail(ResultCode.NotFound, "no such session");
                if (c.Channel is { } ch)
                {
                    if (!_channelMap.TryGetValue(ch, out var dest)) return Fail(ResultCode.NotFound, "no such channel");
                    if (!dest.CanEnter) return Denied(Perm.Enter, "Enter", ch);
                }
                var d = new UserDelta(
                    target, Channel: c.Channel, Mute: c.Mute, Deaf: c.Deaf, Suppress: c.Suppress, SelfMute: c.SelfMute,
                    SelfDeaf: c.SelfDeaf, PrioritySpeaker: c.PrioritySpeaker, Recording: c.Recording, Comment: c.Comment,
                    AvatarHash: c.ResetAvatar == true ? ByteString.Empty : null,
                    ListeningAdd: c.ListeningAdd is { IsEmpty: false } a ? a : (ValueList<uint>?)null,
                    ListeningRemove: c.ListeningRemove is { IsEmpty: false } r ? r : (ValueList<uint>?)null,
                    PluginIdentity: c.PluginIdentity);
                UserDeltaEmit(d, me);
                return CommandResult.Ok();
            }
            case ClientCommand.ChannelCreate c:
            {
                if (!_channelMap.ContainsKey(c.Parent)) return Fail(ResultCode.NotFound, "no such parent");
                if (c.Name.Length == 0 || c.Name.EnumerateRunes().Any(r => !AllowedInChannelName(r)))
                {
                    return Fail(ResultCode.InvalidChannelName, "invalid channel name");
                }
                var id = _nextChannel++;
                var ch = new Channel(
                    id, c.Parent, c.Name, Description: c.Description.Length == 0 ? null : c.Description,
                    Position: c.Position, Temporary: c.Temporary, MaxUsers: c.MaxUsers);
                _channelMap[id] = ch;
                _version++;
                EmitEvent(new ServerEvent.ChannelState(ChannelDelta.Full(ch), me, _version));
                if (c.Temporary) UserDeltaEmit(new UserDelta(me, Channel: id), me);
                return CommandResult.Ok(new CommandReply.Channel(id));
            }
            case ClientCommand.ChannelUpdate c:
            {
                if (!_channelMap.TryGetValue(c.Channel, out var ch)) return Fail(ResultCode.NotFound, "no such channel");
                if (c.Parent is { } np && (np == c.Channel || IsDescendant(np, c.Channel)))
                {
                    return Fail(ResultCode.InvalidArgument, "a channel cannot move into itself");
                }
                var d = new ChannelDelta(c.Channel);
                if (c.Parent is { } p) { ch = ch with { Parent = p }; d = d with { Parent = p }; }
                if (c.Name is { } n) { ch = ch with { Name = n }; d = d with { Name = n }; }
                if (c.Description is { } x) { ch = ch with { Description = x }; d = d with { Description = x }; }
                if (c.Position is { } pos) { ch = ch with { Position = pos }; d = d with { Position = pos }; }
                if (c.MaxUsers is { } mu) { ch = ch with { MaxUsers = mu }; d = d with { MaxUsers = mu }; }
                _channelMap[c.Channel] = ch;
                foreach (var other in c.LinksAdd) Link(c.Channel, other, true);
                foreach (var other in c.LinksRemove) Link(c.Channel, other, false);
                if (!c.LinksAdd.IsEmpty) d = d with { LinksAdd = c.LinksAdd };
                if (!c.LinksRemove.IsEmpty) d = d with { LinksRemove = c.LinksRemove };
                _version++;
                EmitEvent(new ServerEvent.ChannelState(d, me, _version));
                return CommandResult.Ok();
            }
            case ClientCommand.ChannelRemove c:
            {
                if (!_channelMap.TryGetValue(c.Channel, out var ch) || ch.Parent is not { } parent)
                {
                    return Fail(
                        _channelMap.ContainsKey(c.Channel) ? ResultCode.PermissionDenied : ResultCode.NotFound,
                        "cannot remove that channel");
                }
                RemoveChannel(c.Channel, parent, me);
                return CommandResult.Ok();
            }
            case ClientCommand.Text c:
                if (c.Message.Length > (int)_serverConfig.TextMessageLength) return Fail(ResultCode.TextTooLong, "message too long");
                _sentTexts.Add(c.Message);
                return CommandResult.Ok();
            case ClientCommand.VoiceTarget c:
                if (c.Id < 1 || c.Id > 30) return Fail(ResultCode.InvalidArgument, "voice target id must be 1..30");
                return CommandResult.Ok();
            case ClientCommand.Tokens c:
                _tokens = [.. c.Values];
                EmitEvent(new ServerEvent.Permission(Channel.RootId, PermsFor(Channel.RootId), true));
                return CommandResult.Ok();
            case ClientCommand.PermissionQuery c:
                if (!_channelMap.ContainsKey(c.Channel)) return Fail(ResultCode.NotFound, "no such channel");
                return CommandResult.Ok(new CommandReply.Permission(c.Channel, PermsFor(c.Channel)));
            case ClientCommand.AclGet c:
            {
                if (!_channelMap.ContainsKey(c.Channel)) return Fail(ResultCode.NotFound, "no such channel");
                var acl = _acls.GetValueOrDefault(c.Channel) ?? DefaultAcl(c.Channel);
                EmitEvent(new ServerEvent.Acl(acl));
                return CommandResult.Ok(new CommandReply.Acl(acl));
            }
            case ClientCommand.AclSet(var acl):
                if (!_channelMap.ContainsKey(acl.Channel)) return Fail(ResultCode.NotFound, "no such channel");
                _acls[acl.Channel] = acl;
                EmitEvent(new ServerEvent.Permission(acl.Channel, PermsFor(acl.Channel), true));
                return CommandResult.Ok();
            case ClientCommand.QueryUsers c:
            {
                var hits = _registered.Where(r => c.Ids.Contains(r.UserId) || c.Names.Contains(r.Name)).ToList();
                ValueList<uint> ids = hits.Select(h => h.UserId).ToValueList();
                ValueList<string> names = hits.Select(h => h.Name).ToValueList();
                EmitEvent(new ServerEvent.QueryUsers(ids, names));
                return CommandResult.Ok(new CommandReply.QueryUsers(ids, names));
            }
            case ClientCommand.Kick c:
            {
                if (!_userMap.TryGetValue(c.Session, out var u)) return Fail(ResultCode.NotFound, "no such session");
                if (c.Session == me) return Fail(ResultCode.InvalidArgument, "you cannot kick yourself");
                if (c.Ban)
                {
                    _bans.Add(new Ban(
                        u.Name, c.Reason, Scheduler.Now(), Fingerprint: u.Fingerprint, DurationS: c.BanDurationS,
                        BannedBy: _userMap.GetValueOrDefault(me)?.Name ?? ""));
                }
                RemoveUser(c.Session, c.Ban ? RemoveReason.Banned : RemoveReason.Kicked, me, c.Reason);
                return CommandResult.Ok();
            }
            case ClientCommand.BanListGet:
                EmitEvent(new ServerEvent.BanList(_bans));
                return CommandResult.Ok(new CommandReply.Bans(_bans));
            case ClientCommand.BanListSet c:
            {
                // As the server: a ban already on the list keeps its author, a new one is yours.
                var mine = _userMap.GetValueOrDefault(me)?.Name ?? "";
                var old = _bans;
                _bans = c.Bans.Select(b =>
                {
                    var prev = old.FirstOrDefault(o => o.Address == b.Address && o.Fingerprint == b.Fingerprint && o.Start == b.Start);
                    var by = prev is not null ? prev.BannedBy : mine;
                    return b with { BannedBy = string.IsNullOrEmpty(by) ? null : by };
                }).ToList();
                return CommandResult.Ok();
            }
            case ClientCommand.Register c:
            {
                var target = OrSelf(c.Session);
                if (!_userMap.TryGetValue(target, out var u)) return Fail(ResultCode.NotFound, "no such session");
                if (u.UserId is not null) return Fail(ResultCode.Conflict, "already registered");
                var uid = _nextUserId++;
                _registered.Add(new RegisteredUser(uid, u.Name, u.Channel, 1));
                UserDeltaEmit(new UserDelta(target, UserId: uid), me);
                return CommandResult.Ok(new CommandReply.Session(target));
            }
            case ClientCommand.UserListGet:
                EmitEvent(new ServerEvent.UserList(_registered));
                return CommandResult.Ok(new CommandReply.Users(_registered));
            case ClientCommand.UserListUpdate c:
            {
                var i = _registered.FindIndex(r => r.UserId == c.UserId);
                if (i < 0) return Fail(ResultCode.NotFound, "no such user");
                if (c.Remove) _registered.RemoveAt(i);
                else if (c.Name is { } n) _registered[i] = _registered[i] with { Name = n };
                return CommandResult.Ok();
            }
            case ClientCommand.KeyLinkCreate:
            {
                if (_userMap.GetValueOrDefault(me)?.UserId is null) return Fail(ResultCode.NotRegistered, "register first");
                var code = new KeyLinkCode("FAKE-1234-5678", Scheduler.Now() + 10 * 60_000);
                EmitEvent(new ServerEvent.KeyLinkCode(code));
                return CommandResult.Ok(new CommandReply.KeyLinkCode(code));
            }
            case ClientCommand.KeyList c:
            {
                var own = _userMap.GetValueOrDefault(me)?.UserId;
                List<string> fps;
                if (c.UserId is null || c.UserId == own)
                {
                    fps = [.. _keys];
                }
                else
                {
                    var reg = _registered.FirstOrDefault(r => r.UserId == c.UserId);
                    if (reg is null) return Fail(ResultCode.NotFound, "no such user");
                    var online = _userMap.Values.FirstOrDefault(u => u.UserId == c.UserId)?.Fingerprint;
                    fps = Enumerable.Range(0, (int)reg.KeyCount).Select(i =>
                    {
                        if (i == 0 && online is not null) return online;
                        var s = reg.UserId.ToString("x", CultureInfo.InvariantCulture) + i.ToString(CultureInfo.InvariantCulture);
                        return new string('b', Math.Max(0, 64 - s.Length)) + s;
                    }).ToList();
                }
                EmitEvent(new ServerEvent.Keys(fps));
                return CommandResult.Ok(new CommandReply.Keys(fps));
            }
            case ClientCommand.KeyRemove c:
                if (!_keys.Contains(c.Fingerprint)) return Fail(ResultCode.NotFound, "no such key");
                if (_keys.Count == 1) return Fail(ResultCode.Conflict, "cannot remove the last key");
                _keys.RemoveAll(k => k == c.Fingerprint);
                return CommandResult.Ok();
            case ClientCommand.UserStatsGet c:
            {
                if (!_userMap.TryGetValue(OrSelf(c.Session), out var u)) return Fail(ResultCode.NotFound, "no such session");
                var stats = new UserStats(
                    u.Session, u.Fingerprint ?? "", "mumble-neo-web", "fake", "FakeOS", 600,
                    _talkingSet.Contains(u.Session) ? 0u : 12u, 40000, u.UserId is not null,
                    FromClient: new PingStats(1000, 3, 1, 0, 18, 2),
                    FromServer: new UserStatsFromServer(998, 2, 17500),
                    Transport: u.Bridged ? SessionTransport.Classic : u.Session == 4 ? SessionTransport.Relay : SessionTransport.Quic);
                EmitEvent(new ServerEvent.UserStats(stats));
                return CommandResult.Ok(new CommandReply.UserStats(stats));
            }
            case ClientCommand.PluginData:
                return CommandResult.Ok();
            case ClientCommand.ScreenShareStart c:
            {
                if (!_userMap.TryGetValue(me, out var u)) return Fail(ResultCode.NotFound, "no such session");
                var cfg = _serverConfig.ScreenShare;
                if (!cfg.Enabled) return Fail(ResultCode.Unimplemented, "screen sharing is disabled on this server");
                if ((PermsFor(u.Channel) & Perm.ScreenShare) == 0) return Denied(Perm.ScreenShare, "ScreenShare", u.Channel);
                if (c.Width > cfg.MaxWidth || c.Height > cfg.MaxHeight || c.Framerate > cfg.MaxFps)
                {
                    return Fail(ResultCode.InvalidArgument, "share exceeds the server limits");
                }
                const uint shareId = 1;
                var info = new ScreenShareInfo(
                    shareId, c.Codec, c.Width, c.Height, c.Framerate, c.HasAudio, c.AudioChannels,
                    c.Layers.IsEmpty ? [new ScreenShareLayer(c.Width, c.Height, cfg.MaxBitrate)] : c.Layers,
                    Math.Max(1, c.TemporalLayers));
                UserDeltaEmit(new UserDelta(me, ScreenShare: Optional.Some<ScreenShareInfo?>(info)), me);
                EmitEvent(new ServerEvent.ScreenShareStarted(shareId));
                return CommandResult.Ok(new CommandReply.ShareStarted(shareId));
            }
            case ClientCommand.ScreenShareUpdate c:
            {
                if (_userMap.GetValueOrDefault(me)?.ScreenShare is not { } share) return Fail(ResultCode.InvalidArgument, "not sharing");
                if (c.HasAudio && share.AudioChannels == 0) return Fail(ResultCode.InvalidArgument, "the share was started without audio");
                UserDeltaEmit(new UserDelta(me, ScreenShare: Optional.Some<ScreenShareInfo?>(share with { HasAudio = c.HasAudio })), me);
                return CommandResult.Ok();
            }
            case ClientCommand.ScreenShareStop:
                if (_userMap.GetValueOrDefault(me)?.ScreenShare is not null)
                {
                    UserDeltaEmit(new UserDelta(me, ScreenShare: Optional.Some<ScreenShareInfo?>(null)), me);
                }
                return CommandResult.Ok();
            case ClientCommand.ScreenShareWatch c:
            {
                if (!c.Watch) return CommandResult.Ok();
                if (!_userMap.TryGetValue(c.Session, out var u) || u.ScreenShare is null)
                {
                    return Fail(ResultCode.NotFound, "that user is not sharing");
                }
                if (c.Session == me) return Fail(ResultCode.InvalidArgument, "you cannot watch your own share");
                if (u.Channel != _userMap.GetValueOrDefault(me)?.Channel) return Fail(ResultCode.InvalidArgument, "the sharer is not in your channel");
                return CommandResult.Ok();
            }
            case ClientCommand.ServerConfigSet(var c, var reset):
            {
                if ((PermsFor(Channel.RootId) & Perm.Write) == 0) return Denied(Perm.Write, "Write", Channel.RootId);
                if (c.ServerName is { } sn && (IsBlank(sn) || Encoding.UTF8.GetByteCount(sn) > 128))
                {
                    return Fail(ResultCode.InvalidArgument, "server_name must not be empty, at most 128 bytes");
                }
                var next = _serverConfig;
                var flags = Config;
                foreach (var f in reset)
                {
                    next = f switch
                    {
                        ServerConfigField.ServerName => next with { ServerName = flags.ServerName },
                        ServerConfigField.MaxUsers => next with { MaxUsers = flags.MaxUsers },
                        ServerConfigField.RegisteredOnly => next with { RegisteredOnly = flags.RegisteredOnly },
                        ServerConfigField.MaxBandwidth => next with { MaxBandwidth = flags.MaxBandwidth },
                        ServerConfigField.AllowRecording => next with { AllowRecording = flags.AllowRecording },
                        ServerConfigField.ScreenShareEnabled => next with
                        {
                            ScreenShare = next.ScreenShare with { Enabled = flags.ScreenShare.Enabled },
                        },
                        ServerConfigField.CameraEnabled => next with { Camera = next.Camera with { Enabled = flags.Camera.Enabled } },
                        ServerConfigField.TextMessageLength => next with { TextMessageLength = flags.TextMessageLength },
                        ServerConfigField.MaxAttachmentBytes => next with { MaxAttachmentBytes = flags.MaxAttachmentBytes },
                        ServerConfigField.MaxAvatarBytes => next with { MaxAvatarBytes = flags.MaxAvatarBytes },
                        ServerConfigField.MessageLimit => next with { MessageLimit = flags.MessageLimit },
                        ServerConfigField.MessageBurst => next with { MessageBurst = flags.MessageBurst },
                        ServerConfigField.ChannelNestingLimit => next with { ChannelNestingLimit = flags.ChannelNestingLimit },
                        _ => next,
                    };
                }
                next = next with
                {
                    ServerName = c.ServerName ?? next.ServerName,
                    MaxUsers = c.MaxUsers ?? next.MaxUsers,
                    RegisteredOnly = c.RegisteredOnly ?? next.RegisteredOnly,
                    MaxBandwidth = c.MaxBandwidth ?? next.MaxBandwidth,
                    AllowRecording = c.AllowRecording ?? next.AllowRecording,
                    ScreenShare = next.ScreenShare with { Enabled = c.ScreenShareEnabled ?? next.ScreenShare.Enabled },
                    Camera = next.Camera with { Enabled = c.CameraEnabled ?? next.Camera.Enabled },
                    TextMessageLength = c.TextMessageLength ?? next.TextMessageLength,
                    MaxAttachmentBytes = c.MaxAttachmentBytes ?? next.MaxAttachmentBytes,
                    MaxAvatarBytes = c.MaxAvatarBytes ?? next.MaxAvatarBytes,
                    MessageLimit = c.MessageLimit ?? next.MessageLimit,
                    MessageBurst = c.MessageBurst ?? next.MessageBurst,
                    ChannelNestingLimit = c.ChannelNestingLimit ?? next.ChannelNestingLimit,
                };
                var welcome = c.WelcomeText ?? (reset.Contains(ServerConfigField.WelcomeText) ? Welcome : _welcomeText);
                _serverConfig = next;
                string? changed = null;
                if (welcome != _welcomeText)
                {
                    _welcomeText = welcome;
                    changed = welcome;
                }
                EmitEvent(new ServerEvent.Config(next, changed, me));
                if (!next.Camera.Enabled) EndAllCameras();
                return CommandResult.Ok();
            }
            case ClientCommand.ServerStatusGet:
            {
                if ((PermsFor(Channel.RootId) & Perm.Write) == 0) return Denied(Perm.Write, "Write", Channel.RootId);
                var s = new Pb.ServerStatus
                {
                    NowMs = (long)Scheduler.Now(),
                    SampleIntervalMs = 1000,
                    UptimeSecs = 3600,
                    Version = "fake",
                    Overview = new Pb.ServerStatusOverview
                    {
                        Users = (uint)_userMap.Count,
                        Channels = (uint)_channelMap.Count,
                        MaxUsers = _serverConfig.MaxUsers,
                    },
                };
                return CommandResult.Ok(new CommandReply.ServerStatus(s));
            }
            default:
                return Fail(ResultCode.Unimplemented, "unknown command");
        }
    }

    // Engine: audio / transmit (simulated)

    public void SetGate(GateConfig config) => Gate = config;
    public void SetCapture(CaptureConfig config) => Capture = config;
    public void SetDevices(DeviceSettings devices) => Devices = devices;
    public void SetPlayout(PlayoutSettings settings) => Playout = settings;

    public void SetTransmit(TransmitState t)
    {
        var prev = Transmit;
        Transmit = Transmit with
        {
            PttDown = t.PttDown ?? Transmit.PttDown,
            Target = t.Target ?? Transmit.Target,
            SelfMute = t.SelfMute ?? Transmit.SelfMute,
            SelfDeaf = t.SelfDeaf ?? Transmit.SelfDeaf,
        };
        if (Status is not ConnectionStatus.Connected) return;
        var d = new UserDelta(SelfSession);
        if (t.SelfMute is { } m && m != prev.SelfMute) d = d with { SelfMute = m };
        if (t.SelfDeaf is { } dd && dd != prev.SelfDeaf) d = d with { SelfDeaf = dd };
        if (d.SelfMute is not null || d.SelfDeaf is not null) UserDeltaEmit(d, SelfSession);
    }

    public void SetLocal(uint session, LocalUserSettings v)
    {
        var cur = _local.GetValueOrDefault(session) ?? new LocalUserSettings();
        _local[session] = cur with { Volume = v.Volume ?? cur.Volume, Muted = v.Muted ?? cur.Muted };
    }

    // Test and scenario helpers (not part of IEngine)

    /// <summary>Current fake users.</summary>
    public List<User> SnapshotUsers => _userMap.Values.OrderBy(u => u.Session).ToList();

    /// <summary>Emit an arbitrary server event.</summary>
    public void Inject(ServerEvent e) => EmitEvent(e);

    /// <summary>Simulate a remote user starting/stopping to talk.</summary>
    public void SetTalking(uint session, bool on, VoiceContext context = VoiceContext.Normal)
    {
        if (on == _talkingSet.Contains(session)) return;
        if (on) _talkingSet.Add(session);
        else _talkingSet.Remove(session);
        _hub.Emit(new EngineEvent.Talking(session, on, context));
    }

    private static readonly ClientError DefaultLostError = new(ErrorCode.Closed, "The connection timed out.", true);

    /// <summary>Simulate a lost session: reconnecting for ms (or until RetryNow), then a fresh snapshot.</summary>
    public void SimulateReconnect(double ms = 3000, ClientError? lastError = null)
    {
        if (Status is not ConnectionStatus.Connected) return;
        var name = _userMap.GetValueOrDefault(SelfSession)?.Name ?? "guest";
        var channel = _userMap.GetValueOrDefault(SelfSession)?.Channel;
        ClearTimers();
        CameraReconnecting();
        foreach (var s in _talkingSet.ToList()) SetTalking(s, false);
        SetStatus(new ConnectionStatus.Reconnecting(1, Scheduler.Now() + ms, lastError ?? DefaultLostError));
        _pendingRetry = () =>
        {
            _pendingRetry = null;
            SetStatus(new ConnectionStatus.Connecting(2));
            Later(Options.PhaseDelayMs, () => Sync(name, channel));
        };
        Later(ms, () => _pendingRetry?.Invoke());
    }

    // internals

    private ClientError? ValidateJoin(string name)
    {
        if (name.Length == 0) return new ClientError(ErrorCode.NameInvalid, "Pick a name.", false, ClientErrorField.Name);
        if (Options.EnforceUniqueNames
            && Users(name).Skip(1).Any(u => u.Name.ToLowerInvariant() == name.ToLowerInvariant()))
        {
            return new ClientError(ErrorCode.NameTaken, "That name is already in use.", false, ClientErrorField.Name);
        }
        return null;
    }

    private void Sync(string name, uint? lastChannel)
    {
        _channelMap = Channels().ToDictionary(c => c.Id);
        _userMap = Users(name).Concat(CameraUsers(Options.ExtraCameras)).ToDictionary(u => u.Session);
        _registered =
        [
            new RegisteredUser(1, "Alice", 1, 2),
            new RegisteredUser(2, "Carol", 2, 1, LastSeen: Scheduler.Now() - 86_400_000),
        ];
        _bans =
        [
            new Ban("spammer", "spam", Scheduler.Now() - 3_600_000, Address: "203.0.113.7", MaskBits: 32, BannedBy: "Alice"),
        ];
        _version = 1;
        EmitEvent(new ServerEvent.Sync(new SyncSnapshot(
            SelfSession, _welcomeText, PermsFor(Channel.RootId), _serverConfig,
            Channels().Where(c => _channelMap.ContainsKey(c.Id)).Select(c => _channelMap[c.Id]).ToValueList(),
            SnapshotUsers, _version)));
        SetStatus(new ConnectionStatus.Connected(SelfSession));
        if (MicStatus.State != MicState.Open) OpenMic();
        if (lastChannel is { } lc && lc != 1 && _channelMap.GetValueOrDefault(lc)?.CanEnter == true)
        {
            UserDeltaEmit(new UserDelta(SelfSession, Channel: lc), SelfSession);
        }
        if (Transmit.SelfMute == true || Transmit.SelfDeaf == true)
        {
            UserDeltaEmit(new UserDelta(
                SelfSession, SelfMute: Transmit.SelfMute == true ? true : null,
                SelfDeaf: Transmit.SelfDeaf == true ? true : null), SelfSession);
        }
        EmitStats(false, -58);
        CameraSynced();
        if (Options.Script) Tick();
    }

    /// <summary>One step of the ambient script, every 700 ms.</summary>
    private void Tick()
    {
        Later(700, () =>
        {
            if (Status is not ConnectionStatus.Connected) return;
            var step = _scriptStep++;
            uint[] talkers = [2, 4, 3];
            var who = talkers[step % talkers.Length];
            if (_userMap.ContainsKey(who)) SetTalking(who, !_talkingSet.Contains(who));
            if (step == 6)
            {
                var s = _nextSession++;
                var u = MakeUser(s, "Eve", 1);
                _userMap[s] = u;
                _version++;
                EmitEvent(new ServerEvent.UserState(UserDelta.Full(u), 0, _version));
            }
            if (step == 9)
            {
                EmitEvent(new ServerEvent.Text(new TextMessage(2, "hey, can you hear me?", Channels: [1])));
            }
            if (step == 20 && _userMap.Values.FirstOrDefault(u => u.Name == "Eve") is { } eve)
            {
                RemoveUser(eve.Session, RemoveReason.Left, 0, "");
            }
            var open = Gate.Mode == GateMode.Vad ? step % 4 < 2 : Transmit.PttDown == true;
            var db = open ? -22.0 - step % 3 : -58.0;
            if (open && Transmit.SelfMute != true) _framesEncoded += 35;
            EmitStats(open, db);
            Tick();
        });
    }

    private void EmitStats(bool open, double db)
    {
        _hub.Emit(new EngineEvent.Level(new LevelEvent(
            db, open, ThresholdDb: Capture.Auto ? -44 : Gate.ThresholdDb, GainDb: Capture.GainDb)));
        var speakers = _talkingSet.ToValueMap(
            s => s, _ => new SpeakerStats(FramesDecoded: 50 * _scriptStep, Lost: 1, ConcealedMs: 20, BufferedMs: 60, TargetMs: 60));
        _hub.Emit(new EngineEvent.Stats(new EngineStats(
            Transport: _path, Connected: true, RttMs: 18, VoiceRttMs: 17, DatagramsSent: _framesEncoded,
            DatagramsRecv: 50 * _scriptStep, FramesEncoded: _framesEncoded, GateOpen: open, InputDb: db,
            Speakers: speakers,
            E2eePeersVerified: _userMap.Values.Count(u => !u.Bridged && u.Session != SelfSession))));
    }

    /// <summary>
    /// Your permissions in a channel: you start with everything (the fake
    /// makes you an admin so the whole UI can be exercised), and only ACLs
    /// saved with AclSet change that.
    /// </summary>
    internal uint PermsFor(uint ch)
    {
        var chain = new List<uint>();
        uint? c = ch;
        while (c is { } cur)
        {
            if (chain.Contains(cur)) break;
            chain.Insert(0, cur);
            c = _channelMap.GetValueOrDefault(cur)?.Parent;
        }
        if (chain[0] != Channel.RootId) chain.Insert(0, Channel.RootId);
        var mask = Perm.All;
        foreach (var cc in chain)
        {
            if (!_acls.TryGetValue(cc, out var acl)) continue;
            if (!acl.InheritAcls) mask = Perm.Defaults;
            foreach (var e in acl.Acls)
            {
                if (!e.Inherited && (cc == ch ? e.ApplyHere : e.ApplySubs) && AclMatches(e, cc))
                {
                    mask = (mask | e.Grant) & ~e.Deny;
                }
            }
        }
        return mask;
    }

    private bool AclMatches(AclEntry e, uint ch)
    {
        if (!_userMap.TryGetValue(SelfSession, out var me)) return false;
        if (e.UserId is { } uid) return uid == me.UserId;
        var g = e.Group ?? "";
        var negate = g.StartsWith('!');
        if (negate) g = g[1..];
        if (g.StartsWith('~')) g = g[1..];
        bool hit;
        switch (g)
        {
            case "all":
                hit = true;
                break;
            case "auth":
                hit = me.UserId is not null;
                break;
            case "in":
                hit = me.Channel == ch;
                break;
            case "out":
                hit = me.Channel != ch;
                break;
            default:
                if (g.StartsWith('$'))
                {
                    hit = me.Fingerprint == g[1..];
                }
                else if (g.StartsWith('#'))
                {
                    hit = _tokens.Contains(g[1..]);
                }
                else
                {
                    var found = false;
                    uint? c = ch;
                    while (c is { } cur)
                    {
                        var grp = (_acls.GetValueOrDefault(cur) ?? DefaultAcl(cur)).Groups.FirstOrDefault(x => x.Name == g);
                        if (me.UserId is { } myId && grp is not null && grp.Add.Contains(myId))
                        {
                            found = true;
                            break;
                        }
                        if (cur == Channel.RootId) break;
                        c = _channelMap.GetValueOrDefault(cur)?.Parent;
                    }
                    hit = found;
                }
                break;
        }
        return negate ? !hit : hit;
    }

    private static AclState DefaultAcl(uint ch)
    {
        var isRoot = ch == Channel.RootId;
        return new AclState(
            ch, !isRoot,
            [new Group("admin", Inherited: !isRoot, Add: isRoot ? [1] : [], InheritedMembers: isRoot ? [] : [1])],
            [
                new AclEntry(Inherited: !isRoot, Group: "admin", Grant: Perm.All),
                new AclEntry(Inherited: !isRoot, Group: "auth", Grant: Perm.MakeChannel | Perm.LinkChannel),
            ]);
    }

    private void UserDeltaEmit(UserDelta delta, uint actor)
    {
        if (!_userMap.TryGetValue(delta.Session, out var u)) return;
        var d = delta;
        var moved = d.Channel is { } to && to != u.Channel;
        // A share ends with a channel move, as on the server; so does a camera.
        if (moved && u.ScreenShare is not null && !d.ScreenShare.HasValue)
        {
            d = d with { ScreenShare = Optional.Some<ScreenShareInfo?>(null) };
        }
        if (moved && u.Camera is not null && !d.Camera.HasValue)
        {
            d = d with { Camera = Optional.Some<CameraInfo?>(null) };
            if (d.Session == SelfSession) CameraEndedByServer("The server turned your camera off.");
        }
        _userMap[d.Session] = Reducer.ApplyUserDelta(u, d);
        _version++;
        EmitEvent(new ServerEvent.UserState(d, actor, _version));
        if (moved || d.Camera.HasValue) PumpCameras();
    }

    private void RemoveUser(uint session, RemoveReason reason, uint actor, string message)
    {
        _userMap.Remove(session);
        SetTalking(session, false);
        _version++;
        EmitEvent(new ServerEvent.UserRemoved(session, reason, actor, message, _version));
        PumpCameras();
    }

    private void RemoveChannel(uint id, uint parent, uint actor)
    {
        foreach (var child in _channelMap.Values.Where(c => c.Parent == id).ToList()) RemoveChannel(child.Id, parent, actor);
        foreach (var u in _userMap.Values.Where(u => u.Channel == id).ToList())
        {
            UserDeltaEmit(new UserDelta(u.Session, Channel: parent), actor);
        }
        foreach (var k in _channelMap.Keys.ToList())
        {
            _channelMap[k] = _channelMap[k] with { Links = _channelMap[k].Links.RemoveAll(l => l == id) };
        }
        _channelMap.Remove(id);
        _version++;
        EmitEvent(new ServerEvent.ChannelRemoved(id, actor, _version));
    }

    private void Link(uint a, uint b, bool on)
    {
        if (!_channelMap.TryGetValue(a, out var ca) || !_channelMap.TryGetValue(b, out var cb)) return;
        if (on)
        {
            if (!ca.Links.Contains(b)) _channelMap[a] = ca with { Links = ca.Links.Add(b) };
            cb = _channelMap[b];
            if (!cb.Links.Contains(a)) _channelMap[b] = cb with { Links = cb.Links.Add(a) };
        }
        else
        {
            _channelMap[a] = ca with { Links = ca.Links.RemoveAll(l => l == b) };
            cb = _channelMap[b];
            _channelMap[b] = cb with { Links = cb.Links.RemoveAll(l => l == a) };
        }
    }

    private bool IsDescendant(uint id, uint ancestor) => Tree.Ancestors(_channelMap, id).Contains(ancestor);

    private void SetStatus(ConnectionStatus s)
    {
        Status = s;
        _hub.Emit(new EngineEvent.Status(s));
    }

    private void EmitEvent(ServerEvent e) => _hub.Emit(new EngineEvent.Server(e));

    private void Later(double ms, Action f)
    {
        var handle = -1;
        handle = Scheduler.After(ms, () =>
        {
            _timers.Remove(handle);
            f();
        });
        _timers.Add(handle);
    }

    private void ClearTimers()
    {
        foreach (var t in _timers) Scheduler.Cancel(t);
        _timers.Clear();
    }
}
