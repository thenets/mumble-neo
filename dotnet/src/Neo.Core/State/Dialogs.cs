// Which dialog is open. A port of macos/Sources/NeoKit/State/Dialogs.swift
// (web/src/state/dialogs.ts): one dialog at a time, opening another replaces
// it. The UI shows the route as a ContentDialog; ClassicWarning and
// LocalVolume are native additions (the web shows the first inline and the
// second as a popover).

namespace Neo.Core;

public abstract record DialogRoute
{
    private DialogRoute() { }

    /// <summary>Create (Parent set, Channel null) or edit (Channel set) a channel.</summary>
    public sealed record ChannelEdit(uint? Channel, uint? Parent) : DialogRoute;
    public sealed record ChannelLink(uint Channel) : DialogRoute;
    public sealed record Acl(uint Channel) : DialogRoute;
    public sealed record KickBan(uint Session, bool Ban) : DialogRoute;
    public sealed record BanList : DialogRoute;
    public sealed record RegisteredUsers : DialogRoute;
    public sealed record UserInfo(uint Session) : DialogRoute;

    /// <summary>Edit a comment: yours when Session is null.</summary>
    public sealed record Comment(uint? Session) : DialogRoute;
    public sealed record Avatar : DialogRoute;
    public sealed record VoiceTargets : DialogRoute;
    public sealed record ServerInfo : DialogRoute;
    public sealed record Identity : DialogRoute;

    /// <summary>In-call encryption details: is your channel end-to-end encrypted, who uses a classic client.</summary>
    public sealed record Encryption : DialogRoute;
    public sealed record ServerStatus : DialogRoute;

    /// <summary>Why your channel is not end-to-end encrypted (the classic users in your audience).</summary>
    public sealed record ClassicWarning : DialogRoute;

    /// <summary>Local volume and mute for one user.</summary>
    public sealed record LocalVolume(uint Session) : DialogRoute;

    /// <summary>The web's DialogKind name (tests and logs).</summary>
    public string Kind => this switch
    {
        ChannelEdit => "channelEdit",
        ChannelLink => "channelLink",
        Acl => "acl",
        KickBan => "kickBan",
        BanList => "banList",
        RegisteredUsers => "registeredUsers",
        UserInfo => "userInfo",
        Comment => "comment",
        Avatar => "avatar",
        VoiceTargets => "voiceTargets",
        ServerInfo => "serverInfo",
        Identity => "identity",
        Encryption => "encryption",
        ServerStatus => "serverStatus",
        ClassicWarning => "classicWarning",
        _ => "localVolume",
    };

    /// <summary>
    /// Whether this build draws the dialog itself; the rest show a stub until
    /// later lanes fill them (the Mac's set).
    /// </summary>
    public bool IsImplemented => this is ServerInfo or Encryption or ClassicWarning or LocalVolume or Identity
        or UserInfo or VoiceTargets;

    /// <summary>The dialog's title.</summary>
    public string Title => this switch
    {
        ChannelEdit e => e.Channel is null ? "Create Channel" : "Edit Channel",
        ChannelLink => "Link Channels",
        Acl => "Access Control",
        KickBan k => k.Ban ? "Ban User" : "Kick User",
        BanList => "Ban List",
        RegisteredUsers => "Registered Users",
        UserInfo => "User Information",
        Comment c => c.Session is null ? "Edit Comment" : "Comment",
        Avatar => "Change Avatar",
        VoiceTargets => "Voice Targets",
        ServerInfo => "Server Information",
        Identity => "Identity and Linked Devices",
        Encryption => "Encryption Details",
        ServerStatus => "Server Status",
        ClassicWarning => "Not End-to-End Encrypted",
        _ => "Local Volume",
    };
}

/// <summary>One dialog at a time (web dialogStore). Swift's mutating struct: changed in place.</summary>
public sealed record DialogState
{
    public DialogRoute? Current { get; private set; }

    /// <summary>Open a dialog, replacing any open one.</summary>
    public void Open(DialogRoute d) => Current = d;

    public void Close() => Current = null;

    /// <summary>A dialog about a user or channel that is gone closes by itself.</summary>
    public void Prune(AppState s)
    {
        if (Current is not { } d) return;
        var gone = d switch
        {
            DialogRoute.KickBan k => !s.Users.ContainsKey(k.Session),
            DialogRoute.UserInfo u => !s.Users.ContainsKey(u.Session),
            DialogRoute.LocalVolume l => !s.Users.ContainsKey(l.Session),
            DialogRoute.Comment { Session: { } session } => !s.Users.ContainsKey(session),
            DialogRoute.ChannelEdit { Channel: { } channel } => !s.Channels.ContainsKey(channel),
            DialogRoute.ChannelLink c => !s.Channels.ContainsKey(c.Channel),
            DialogRoute.Acl a => !s.Channels.ContainsKey(a.Channel),
            _ => false,
        };
        if (gone || !s.Synced) Current = null;
    }
}
