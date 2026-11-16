// AppModel's chat bookkeeping: the unread inbox, the effects new lines set
// off (notifications and sounds, run by the app), the join and leave cues,
// and keeping a direct conversation open across a reconnect. A port of
// macos/Sources/NeoKit/Chat/AppModel+Chat.swift.

namespace Neo.Core;

public sealed partial class AppModel
{
    /// <summary>Unread lines per conversation (mutated in place; a change raises PropertyChanged("Inbox")).</summary>
    public ChatInbox Inbox { get; } = new();

    /// <summary>Notifications and sounds the chat asks for (the app's notifier and sound player).</summary>
    public event Action<ChatEffect>? ChatEffectRaised;

    private void Raise(ChatEffect e) => ChatEffectRaised?.Invoke(e);

    /// <summary>The conversation on screen.</summary>
    public Conversation? ActiveConversation => ChatTarget switch
    {
        ChatTarget.UserTarget(var s) => State.Users.Get(s) is { } u ? Conversation.Direct(ChatPeer.Key(u)) : null,
        _ => Conversation.Room,
    };

    /// <summary>A person's direct conversation.</summary>
    public Conversation? ConversationWith(uint session) =>
        State.Users.Get(session) is { } u ? Conversation.Direct(ChatPeer.Key(u)) : null;

    /// <summary>Unread direct lines from this person.</summary>
    public int UnreadDirect(uint session) => ConversationWith(session) is { } c ? Inbox.Unread.Count(c) : 0;

    /// <summary>
    /// The people with a direct conversation to offer in the chat header:
    /// those online you have exchanged direct lines with, plus the one on
    /// screen. In name order.
    /// </summary>
    public List<User> DirectPeople
    {
        get
        {
            var keys = new HashSet<string>();
            foreach (var l in State.Chat)
            {
                if (l.Scope == ChatScope.Direct && ChatPeer.ConversationOf(l) is { DirectKey: { } k }) keys.Add(k);
            }
            uint? active = ChatTarget is ChatTarget.UserTarget(var s) ? s : null;
            return Tree.Sorted(
                State.Users.Values.Where(u => u.Session != State.Session && (u.Session == active || keys.Contains(ChatPeer.Key(u)))),
                Tree.UserOrder);
        }
    }

    /// <summary>
    /// Show a conversation (a notification's click): the channel chat, or the
    /// direct one with whoever holds that key now. False when they are gone.
    /// </summary>
    public bool OpenConversation(Conversation c)
    {
        if (c.DirectKey is not { } key)
        {
            if (ChatTarget is ChatTarget.UserTarget) ChatTarget = ChatTarget.Channel;
            return true;
        }
        var u = State.Users.Values.FirstOrDefault(u => u.Session != State.Session && ChatPeer.Key(u) == key);
        if (u is null) return false;
        ChatTarget = ChatTarget.User(u.Session);
        return true;
    }

    /// <summary>Recount what is unread and run what the new lines set off.</summary>
    public void RefreshChat()
    {
        var s = Settings.Settings;
        var effects = Inbox.Update(new ChatInbox.Context(
            State.Chat, State.Session, SelfUser?.Name, ActiveConversation, WindowFocused, s.NotifySound));
        OnPropertyChanged(nameof(Inbox));
        foreach (var e in effects) Raise(e);
    }

    /// <summary>After every reducer step (Dispatch).</summary>
    private void ChatDidChange(AppAction a, AppState before)
    {
        if (a is AppAction.Status { Value: ConnectionStatus.Idle })
        {
            Inbox.Reset(State.ChatSeq);
            OnPropertyChanged(nameof(Inbox));
            return;
        }
        if (a is AppAction.Event(var ev))
        {
            switch (ev)
            {
                case ServerEvent.Sync:
                    // A reconnect renumbers the sessions: keep the direct
                    // conversation on screen with the same person, when they are back.
                    if (ChatTarget is ChatTarget.UserTarget(var old) && before.Users.Get(old) is { } u)
                    {
                        var key = ChatPeer.Key(u);
                        var again = State.Users.Values.FirstOrDefault(x => x.Session != State.Session && ChatPeer.Key(x) == key);
                        ChatTarget = again is not null ? ChatTarget.User(again.Session) : ChatTarget.Channel;
                    }
                    if (SelectedUser is { } sel && !State.Users.ContainsKey(sel)) SelectedUser = null;
                    break;
                case ServerEvent.UserState or ServerEvent.UserRemoved:
                    if (Settings.Settings.PresenceSound && Presence.Cue(before, State) is { } cue) Raise(new ChatEffect.Sound(cue));
                    break;
            }
        }
        if (State.ChatSeq != before.ChatSeq || State.Session != before.Session) RefreshChat();
    }
}
