// What is unread in the chat, and what a new line should set off: a
// notification, a sound. A port of macos/Sources/NeoKit/Chat/ChatInbox.swift
// (a native take on the web's UnreadCounter and useNotifySound), per
// conversation instead of one count:
//
//   - a conversation is the channel chat (every channel and tree line) or a
//     direct conversation with one person, keyed by their fingerprint
//     (ChatPeer), so it outlives the session numbers a reconnect changes;
//   - a line is unread until its conversation is on screen in a focused
//     window. Your own lines and the server's notices never count;
//   - away from the window, a direct line or a line that mentions you is a
//     notification, and any counted line plays the message sound when the
//     setting is on.

namespace Neo.Core;

/// <summary>One chat conversation: the room (every channel and tree line) or a direct one (DirectKey = ChatPeer.Key).</summary>
public readonly record struct Conversation(string? DirectKey)
{
    /// <summary>Every channel and tree line (the transcript of "This channel").</summary>
    public static Conversation Room => default;

    /// <summary>Direct lines with one person (their ChatPeer.Key).</summary>
    public static Conversation Direct(string key) => new(key);

    public bool IsRoom => DirectKey is null;

    public override string ToString() => DirectKey is null ? "room" : $"direct({DirectKey})";
}

public static partial class ChatPeer
{
    /// <summary>The conversation a line belongs to; null for the server's notices.</summary>
    public static Conversation? ConversationOf(ChatLine l) => l.Scope switch
    {
        ChatScope.System => null,
        ChatScope.Direct => Conversation.Direct(l.Peer ?? $"session:{l.TargetId ?? 0}"),
        _ => Conversation.Room,
    };
}

/// <summary>The synthesised cues (ChatSounds, a port of the web's beep.ts).</summary>
public enum ChatSound
{
    /// <summary>A message arrived while you were away.</summary>
    Message,
    /// <summary>Someone came into your channel.</summary>
    Join,
    /// <summary>Someone left your channel.</summary>
    Leave,
}

public enum ChatNoticeKind { Direct, Mention }

/// <summary>A notification: a direct message, or a mention of you, while away.</summary>
public sealed record ChatNotice(ChatNoticeKind Kind, string From, string Text, Conversation Conversation, int LineId);

/// <summary>What a new line asks of the desktop.</summary>
public abstract record ChatEffect
{
    private ChatEffect() { }

    public sealed record Notify(ChatNotice Notice) : ChatEffect;
    public sealed record Sound(ChatSound Value) : ChatEffect;
}

/// <summary>Unread lines per conversation, and per channel for the sidebar.</summary>
public sealed record UnreadCounts
{
    public ValueMap<Conversation, int> Conversations { get; init; }

    /// <summary>
    /// The channel chat's unread lines by the channel they went to (a tree
    /// line counts for the channel it was sent from).
    /// </summary>
    public ValueMap<uint, int> Channels { get; init; }

    /// <summary>Conversations whose unread lines mention you.</summary>
    public IReadOnlySet<Conversation> Mentioned { get; init; } = new HashSet<Conversation>();

    public int Total => Conversations.Values.Sum();

    public int Count(Conversation c) => Conversations.TryGetValue(c, out var n) ? n : 0;
}

/// <summary>Swift's mutating struct: changed in place by Reset and Update.</summary>
public sealed record ChatInbox
{
    /// <summary>Per conversation, the newest line id seen.</summary>
    public ValueMap<Conversation, int> Seen { get; private set; }

    /// <summary>Lines up to here are seen everywhere (what was there at the last reset).</summary>
    public int Floor { get; private set; }

    /// <summary>The newest line id already looked at for effects.</summary>
    public int Processed { get; private set; }

    public UnreadCounts Unread { get; private set; } = new();

    /// <summary>What Update() needs from the app.</summary>
    public sealed record Context(
        IReadOnlyList<ChatLine> Chat,
        uint? SelfSession,
        string? SelfName,
        /// <summary>The conversation on screen; null when none is.</summary>
        Conversation? Active,
        /// <summary>The main window has focus: what is on screen is being read.</summary>
        bool Focused,
        bool NotifySound);

    /// <summary>Whether a line can be unread at all: someone else's message.</summary>
    public static bool Counts(ChatLine l, uint? selfSession) =>
        l.Scope != ChatScope.System && !l.Welcome && !l.Outgoing && (selfSession is null || l.FromSession != selfSession);

    /// <summary>Back on the join screen: nothing is unread, and the next lines start fresh.</summary>
    public void Reset(int chatSeq)
    {
        Seen = default;
        Floor = chatSeq;
        Processed = Math.Max(Processed, chatSeq);
        Unread = new UnreadCounts();
    }

    /// <summary>
    /// New lines, a new conversation on screen, focus gained or lost: mark
    /// what is being read, recount, and return what the new lines set off.
    /// </summary>
    public List<ChatEffect> Update(Context c)
    {
        var effects = new List<ChatEffect>();
        var newest = c.Chat.Count > 0 ? c.Chat[^1].Id : Processed;
        var counted = false;
        foreach (var l in c.Chat)
        {
            if (l.Id <= Processed) continue;
            if (!Counts(l, c.SelfSession) || ChatPeer.ConversationOf(l) is not { } conv) continue;
            counted = true;
            if (c.Focused) continue;
            if (l.Scope == ChatScope.Direct)
                effects.Add(new ChatEffect.Notify(new ChatNotice(ChatNoticeKind.Direct, l.From, l.Text, conv, l.Id)));
            else if (c.SelfName is { } me && Mentions.Contains(l.Text, me))
                effects.Add(new ChatEffect.Notify(new ChatNotice(ChatNoticeKind.Mention, l.From, l.Text, conv, l.Id)));
        }
        Processed = Math.Max(Processed, newest);
        if (c.Focused && c.Active is { } active)
            Seen = Seen.SetItem(active, Math.Max(Seen.TryGetValue(active, out var s) ? s : Floor, newest));
        Recount(c);
        if (counted && !c.Focused && c.NotifySound) effects.Add(new ChatEffect.Sound(ChatSound.Message));
        return effects;
    }

    private void Recount(Context c)
    {
        var conversations = new Dictionary<Conversation, int>();
        var channels = new Dictionary<uint, int>();
        var mentioned = new HashSet<Conversation>();
        foreach (var l in c.Chat)
        {
            if (!Counts(l, c.SelfSession) || ChatPeer.ConversationOf(l) is not { } conv) continue;
            if (l.Id <= (Seen.TryGetValue(conv, out var s) ? s : Floor)) continue;
            conversations[conv] = conversations.GetValueOrDefault(conv) + 1;
            if (conv.IsRoom && l.TargetId is { } ch) channels[ch] = channels.GetValueOrDefault(ch) + 1;
            if (c.SelfName is { } me && Mentions.Contains(l.Text, me)) mentioned.Add(conv);
        }
        Unread = new UnreadCounts { Conversations = conversations, Channels = channels, Mentioned = mentioned };
    }
}

/// <summary>
/// Who came into or went out of your channel between two states, for the
/// join and leave cues; a port of web/src/state/presence.ts. Only other
/// people count: your own move, a (re)sync and anything before the first
/// sync stay quiet. A join wins when one change does both.
/// </summary>
public static class Presence
{
    public static ChatSound? Cue(AppState prev, AppState next)
    {
        if (!prev.Synced || !next.Synced || next.Session is not { } me || prev.Session != me) return null;
        if (prev.Users.Get(me)?.Channel is not { } mine || next.Users.Get(me)?.Channel != mine) return null;
        foreach (var u in next.Users.Values)
        {
            if (u.Session != me && u.Channel == mine && prev.Users.Get(u.Session)?.Channel != mine) return ChatSound.Join;
        }
        foreach (var u in prev.Users.Values)
        {
            if (u.Session != me && u.Channel == mine && next.Users.Get(u.Session)?.Channel != mine) return ChatSound.Leave;
        }
        return null;
    }
}
