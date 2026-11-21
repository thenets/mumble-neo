// The app state and its reducer: a pure function over connection status
// changes and server events. A port of macos/Sources/NeoKit/State/Reducer.swift
// (web/src/state/reducer.ts). A sync snapshot replaces the world; deltas
// upsert or remove one channel or user. Talking, the mic level and the engine
// stats live apart (AppModel) so they never touch this state.
//
// AppState is an immutable record; Swift's `inout AppState` is `ref AppState`
// here (Apply replaces the reference with the next state).

namespace Neo.Core;

public sealed record AppState
{
    /// <summary>Keep the scrollback bounded: a long-lived window must not grow without limit.</summary>
    public const int MaxChatLines = 400;

    public ConnectionStatus Status { get; init; } = new ConnectionStatus.Idle();

    /// <summary>A sync arrived since the last Connect(): the workspace is showing.</summary>
    public bool Synced { get; init; }

    public uint? Session { get; init; }
    public ServerConfig? Config { get; init; }
    public string WelcomeText { get; init; } = "";
    public ValueMap<uint, Channel> Channels { get; init; }
    public ValueMap<uint, User> Users { get; init; }

    /// <summary>Your permissions per channel, as far as the server told us (Cached bit stripped).</summary>
    public ValueMap<uint, uint> Permissions { get; init; }

    /// <summary>Bumped by every PermissionInfo{flush}: a query answered across one is stale.</summary>
    public int PermEpoch { get; init; }

    /// <summary>state_version of the last applied delta.</summary>
    public ulong Version { get; init; }

    public ValueList<ChatLine> Chat { get; init; }
    public int ChatSeq { get; init; }

    /// <summary>The error that sent us back to the join screen.</summary>
    public ClientError? JoinError { get; init; }

    public User? SelfUser => Session is { } s ? Users.Get(s) : null;
}

public abstract record AppAction
{
    private AppAction() { }

    public sealed record Status(ConnectionStatus Value) : AppAction;
    public sealed record Event(ServerEvent Value) : AppAction;

    /// <summary>A line you sent (the server does not echo your own text back).</summary>
    public sealed record Chat(ChatLine Line) : AppAction;

    public sealed record System(string Text) : AppAction;
    public sealed record Permission(uint Channel, uint Permissions) : AppAction;

    /// <summary>Connect() was called: forget the last join error.</summary>
    public sealed record Connecting : AppAction;
}

public static class Reducer
{
    /// <summary>The clock the reducer stamps lines with (ms since the epoch); tests replace it.</summary>
    public static Func<double> Now { get; set; } = () => (DateTime.UtcNow - DateTime.UnixEpoch).TotalMilliseconds;

    public static void PushChat(ref AppState state, ChatLine line)
    {
        var id = state.ChatSeq + 1;
        var chat = state.Chat;
        if (chat.Count >= AppState.MaxChatLines)
        {
            chat = chat.RemoveRange(0, chat.Count - AppState.MaxChatLines + 1);
        }
        state = state with { Chat = chat.Add(line with { Id = id }), ChatSeq = id };
    }

    public static void SystemLine(ref AppState state, string text) =>
        PushChat(ref state, new ChatLine("", 0, text, ChatScope.System, Now()));

    public static AppState Reduce(AppState state, AppAction action)
    {
        var s = state;
        Apply(ref s, action);
        return s;
    }

    public static void Apply(ref AppState s, AppAction action)
    {
        switch (action)
        {
            case AppAction.Status(var st):
                ApplyStatus(ref s, st);
                break;
            case AppAction.Event(var e):
                ApplyEvent(ref s, e);
                break;
            case AppAction.Chat(var line):
                PushChat(ref s, line);
                break;
            case AppAction.System(var text):
                SystemLine(ref s, text);
                break;
            case AppAction.Permission(var channel, var permissions):
                s = s with { Permissions = s.Permissions.SetItem(channel, permissions & ~Perm.Cached) };
                break;
            case AppAction.Connecting:
                s = s with { JoinError = null };
                break;
        }
    }

    private static AppState ClearWorld(AppState s) => s with
    {
        Synced = false,
        Session = null,
        Config = null,
        WelcomeText = "",
        Channels = default,
        Users = default,
        Permissions = default,
        Version = 0,
    };

    internal static void ApplyStatus(ref AppState s, ConnectionStatus status)
    {
        if (status is ConnectionStatus.Idle idle)
        {
            // Back to the join screen: the world is gone, the reason stays.
            s = ClearWorld(s) with { Status = status, JoinError = idle.Error, Chat = default };
        }
        else
        {
            // Reconnecting keeps the (stale) world under the banner.
            s = s with { Status = status };
        }
    }

    internal static bool IsStale(AppState s, ulong version) => version > 0 && version <= s.Version;

    internal static string NameOf(AppState s, uint session)
    {
        if (session == 0) return "the server";
        return s.Users.Get(session)?.Name ?? $"#{session}";
    }

    private static ValueMap<uint, uint> RootOnlyMask(uint rootPermissions) =>
        ValueMap<uint, uint>.Empty.SetItem(Channel.RootId, rootPermissions & ~Perm.Cached);

    internal static void ApplyEvent(ref AppState s, ServerEvent e)
    {
        switch (e)
        {
            case ServerEvent.Sync(var snap):
            {
                var reconnected = s.Synced;
                var previousWelcome = s.WelcomeText;
                s = s with
                {
                    Synced = true,
                    Session = snap.Session,
                    Config = snap.Config,
                    WelcomeText = snap.WelcomeText,
                    Channels = snap.Channels.ToValueMap(c => c.Id, Normalize),
                    Users = snap.Users.ToValueMap(u => u.Session, Normalize),
                    Permissions = RootOnlyMask(snap.RootPermissions),
                    PermEpoch = s.PermEpoch + 1,
                    Version = snap.Version,
                    JoinError = null,
                };
                if (reconnected) SystemLine(ref s, "Reconnected.");
                // The welcome text opens the chat once per join; a reconnect
                // repeats it only when the server changed it meanwhile.
                if (!string.IsNullOrWhiteSpace(snap.WelcomeText) && (!reconnected || snap.WelcomeText != previousWelcome))
                {
                    PushChat(ref s, new ChatLine("server", 0, snap.WelcomeText, ChatScope.System, Now(), Welcome: true));
                }
                break;
            }
            case ServerEvent.Config(var config, var welcomeText, _):
                s = s with { Config = config };
                if (welcomeText is { } w && w != s.WelcomeText)
                {
                    s = s with { WelcomeText = w };
                    if (!string.IsNullOrWhiteSpace(w))
                    {
                        PushChat(ref s, new ChatLine("server", 0, w, ChatScope.System, Now(), Welcome: true));
                    }
                }
                break;
            case ServerEvent.ChannelState(var delta, _, var version):
            {
                if (IsStale(s, version)) return;
                var channels = s.Channels;
                UpsertChannel(ref channels, delta);
                s = s with { Channels = channels, Version = Math.Max(s.Version, version) };
                break;
            }
            case ServerEvent.ChannelRemoved(var id, _, var version):
            {
                if (IsStale(s, version)) return;
                s = s with { Version = Math.Max(s.Version, version) };
                if (!s.Channels.ContainsKey(id)) return;
                var gone = Tree.Subtree(s.Channels, id).ToHashSet();
                var channels = s.Channels.RemoveRange(gone);
                var remaining = channels;
                foreach (var (cid, ch) in remaining)
                {
                    if (ch.Links.Any(gone.Contains))
                    {
                        channels = channels.SetItem(cid, ch with { Links = ch.Links.RemoveAll(gone.Contains) });
                    }
                }
                s = s with { Channels = channels, Permissions = s.Permissions.RemoveRange(gone) };
                break;
            }
            case ServerEvent.UserState(var delta, _, var version):
            {
                if (IsStale(s, version)) return;
                var known = s.Users.ContainsKey(delta.Session);
                s = s with
                {
                    Users = s.Users.SetItem(delta.Session, ApplyUserDelta(s.Users.Get(delta.Session), delta)),
                    Version = Math.Max(s.Version, version),
                };
                if (!known && s.Synced && delta.Session != s.Session)
                {
                    SystemLine(ref s, $"{delta.Name ?? $"#{delta.Session}"} connected.");
                }
                break;
            }
            case ServerEvent.UserRemoved(var session, var reason, var actor, var message, var version):
            {
                if (IsStale(s, version)) return;
                var who = s.Users.Get(session);
                var by = actor != 0 ? $" by {NameOf(s, actor)}" : "";
                s = s with { Users = s.Users.Remove(session), Version = Math.Max(s.Version, version) };
                if (who is not null && session != s.Session)
                {
                    var why = message.Length == 0 ? "" : $": {message}";
                    var text = reason switch
                    {
                        RemoveReason.Kicked => $"{who.Name} was kicked{by}{why}.",
                        RemoveReason.Banned => $"{who.Name} was banned{by}{why}.",
                        _ => $"{who.Name} disconnected.",
                    };
                    SystemLine(ref s, text);
                }
                break;
            }
            case ServerEvent.Text(var m):
            {
                var scope = !m.Channels.IsEmpty ? ChatScope.Channel : !m.Trees.IsEmpty ? ChatScope.Tree : ChatScope.Direct;
                // A direct line is filed under the other party: the sender, or for
                // your own (echoed) line, the first recipient.
                uint? targetId = scope switch
                {
                    ChatScope.Channel => m.Channels[0],
                    ChatScope.Tree => m.Trees[0],
                    _ => m.Actor == s.Session ? (m.Sessions.IsEmpty ? null : m.Sessions[0]) : m.Actor,
                };
                // A direct line's conversation follows the person, not the session.
                var peer = scope == ChatScope.Direct && targetId is { } t && s.Users.Get(t) is { } u ? ChatPeer.Key(u) : null;
                PushChat(
                    ref s,
                    new ChatLine(
                        m.Actor == 0 ? "server" : NameOf(s, m.Actor), m.Actor, m.Message, scope, Now(),
                        TargetId: targetId, Attachments: m.Attachments, Peer: peer,
                        Outgoing: s.Session is not null && m.Actor == s.Session));
                break;
            }
            case ServerEvent.Permission(var channel, var permissions, var flush):
            {
                if (!flush)
                {
                    s = s with { Permissions = s.Permissions.SetItem(channel, permissions & ~Perm.Cached) };
                    return;
                }
                // Flush: drop every cached mask (root too: it may be stale), then
                // record the one the flush carries. A real mask always has Cached
                // set on the wire, so 0 is a bare flush with no mask at all.
                var perms = ValueMap<uint, uint>.Empty;
                if (permissions != 0) perms = perms.SetItem(channel, permissions & ~Perm.Cached);
                s = s with { Permissions = perms, PermEpoch = s.PermEpoch + 1 };
                break;
            }
            default:
                // Typed replies (acl, banList, userList, userStats, ...) belong to
                // the dialogs that asked for them.
                return;
        }
    }

    internal static Channel Normalize(Channel c)
    {
        var seen = new HashSet<uint>();
        var links = c.Links.Where(l => l != c.Id && seen.Add(l)).ToValueList();
        return c with
        {
            Links = links,
            DescriptionHash = c.DescriptionHash is { IsEmpty: true } ? null : c.DescriptionHash,
        };
    }

    internal static User Normalize(User u)
    {
        var seen = new HashSet<uint>();
        return u with
        {
            Listening = u.Listening.Where(seen.Add).ToValueList(),
            AvatarHash = u.AvatarHash is { IsEmpty: true } ? null : u.AvatarHash,
            CommentHash = u.CommentHash is { IsEmpty: true } ? null : u.CommentHash,
            // User id 0 is no registration (neo.proto UserState.user_id: "unset, or cleared to 0").
            UserId = u.UserId == 0 ? null : u.UserId,
        };
    }

    /// <summary>Apply a channel delta; links are symmetric, so the other side is updated too.</summary>
    public static void UpsertChannel(ref ValueMap<uint, Channel> channels, ChannelDelta d)
    {
        var prev = channels.Get(d.Id);
        var next = prev ?? new Channel(d.Id, d.Id == Channel.RootId ? null : Channel.RootId, "");
        next = next with
        {
            Parent = d.Parent ?? next.Parent,
            Name = d.Name ?? next.Name,
            Description = d.Description ?? next.Description,
            DescriptionHash = d.DescriptionHash ?? next.DescriptionHash,
            Position = d.Position ?? next.Position,
            Temporary = d.Temporary ?? next.Temporary,
            MaxUsers = d.MaxUsers ?? next.MaxUsers,
            Links = d.Links ?? next.Links,
            CanEnter = d.CanEnter ?? next.CanEnter,
            EnterRestricted = d.EnterRestricted ?? next.EnterRestricted,
        };
        if (d.Id == Channel.RootId) next = next with { Parent = null };
        var before = prev?.Links ?? default;
        var links = next.Links;
        foreach (var l in d.LinksAdd ?? default)
        {
            if (!links.Contains(l)) links = links.Add(l);
        }
        var remove = (d.LinksRemove ?? default).ToHashSet();
        var id = next.Id;
        links = links.RemoveAll(l => remove.Contains(l) || l == id);
        next = Normalize(next with { Links = links });
        channels = channels.SetItem(next.Id, next);
        // Mirror the change on the other side of each link.
        foreach (var l in next.Links)
        {
            if (before.Contains(l)) continue;
            if (channels.Get(l) is { } other && !other.Links.Contains(id))
            {
                channels = channels.SetItem(l, other with { Links = other.Links.Add(id) });
            }
        }
        foreach (var l in before)
        {
            if (next.Links.Contains(l)) continue;
            if (channels.Get(l) is { } other && other.Links.Contains(id))
            {
                channels = channels.SetItem(l, other with { Links = other.Links.RemoveAll(x => x == id) });
            }
        }
    }

    public static User ApplyUserDelta(User? prev, UserDelta d)
    {
        var u = prev ?? new User(d.Session, "", Channel.RootId);
        u = u with
        {
            UserId = d.UserId ?? u.UserId,
            Name = d.Name ?? u.Name,
            Channel = d.Channel ?? u.Channel,
            Mute = d.Mute ?? u.Mute,
            Deaf = d.Deaf ?? u.Deaf,
            Suppress = d.Suppress ?? u.Suppress,
            SelfMute = d.SelfMute ?? u.SelfMute,
            SelfDeaf = d.SelfDeaf ?? u.SelfDeaf,
            PrioritySpeaker = d.PrioritySpeaker ?? u.PrioritySpeaker,
            Recording = d.Recording ?? u.Recording,
            ScreenShare = d.ScreenShare.HasValue ? d.ScreenShare.Value : u.ScreenShare,
            Camera = d.Camera.HasValue ? d.Camera.Value : u.Camera,
            Comment = d.Comment ?? u.Comment,
            CommentHash = d.CommentHash ?? u.CommentHash,
            AvatarHash = d.AvatarHash ?? u.AvatarHash,
            Fingerprint = d.Fingerprint ?? u.Fingerprint,
            Bridged = d.Bridged ?? u.Bridged,
            Listening = d.Listening ?? u.Listening,
            PluginIdentity = d.PluginIdentity ?? u.PluginIdentity,
        };
        if (d.ListeningAdd is not null || d.ListeningRemove is not null)
        {
            var list = u.Listening;
            foreach (var c in d.ListeningAdd ?? default)
            {
                if (!list.Contains(c)) list = list.Add(c);
            }
            var remove = (d.ListeningRemove ?? default).ToHashSet();
            u = u with { Listening = list.RemoveAll(remove.Contains) };
        }
        if (d.ListeningVolume is { } lv)
        {
            u = u with { ListeningVolume = (u.ListeningVolume ?? default).SetItems(lv) };
        }
        return Normalize(u);
    }

    // Permission selectors (web state/app.ts)

    /// <summary>
    /// Your permission mask in a channel: what the server told us, else the
    /// root mask for root-only bits and the defaults for the rest. Unknown is
    /// optimistic on purpose: the server has the last word.
    /// </summary>
    public static uint PermsIn(AppState s, uint channel)
    {
        var root = s.Permissions.Get(Channel.RootId) ?? Perm.Defaults;
        if (s.Permissions.Get(channel) is not { } own) return root;
        return (own & ~Perm.RootOnly) | (root & Perm.RootOnly);
    }

    public static bool Can(AppState s, uint channel, uint perm)
    {
        var mask = (perm & Perm.RootOnly) == perm ? (s.Permissions.Get(Channel.RootId) ?? Perm.Defaults) : PermsIn(s, channel);
        return (mask & perm) == perm;
    }

    public static bool PermissionKnown(AppState s, uint channel) => s.Permissions.ContainsKey(channel);
}
