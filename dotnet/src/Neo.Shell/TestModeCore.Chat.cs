// Test mode's chat half (Phase 3 lane 1), the AppModel part: a port of
// macos/Sources/NeoTestMode/TestModeChat.swift, for web/integration/native-e2e.mjs.
// The desktop's part (badge, notifications, cues, focus) is the shell's
// (Windows: TestMode.Chat.cs).
//
//   neotest chat scope=channel|tree|direct from=<name> text=<text> id=<n>
//                                         a line from someone else arrived
//   neotest sent scope=channel|tree|direct to=<name> text=<text>
//                                         the server took a line you sent
//   neotest unread total=<n> room=<n> direct=<n>    the counts changed
//
//   say <text>                 to your channel
//   dm <name> <text>           a direct message, and that conversation on screen

using Neo.Core;

namespace Neo.Shell;

public abstract partial class TestModeCore
{
    private int _chatLastLine;
    private UnreadCounts? _chatLastUnread;

    private void RegisterChatCore()
    {
        _chatLastLine = _model.State.ChatSeq;
        ModelChanges += name =>
        {
            if (name is nameof(AppModel.State) or nameof(AppModel.Inbox) or null) ChatWatch();
        };
        ChatWatch();

        Command("say", arg =>
        {
            var label = _model.SelfUser is { } me ? _model.State.Channels.Get(me.Channel)?.Name ?? "?" : "?";
            _ = ChatSend(arg, ChatTarget.Channel, label);
        });
        Command("dm", arg =>
        {
            var parts = arg.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length != 2 || OtherUser(parts[0]) is not { } u)
            {
                Error($"dm needs a present user and a text: {arg}");
                return;
            }
            var to = ChatTarget.User(u.Session);
            _model.ChatTarget = to;
            _ = ChatSend(parts[1], to, u.Name);
        });
    }

    /// <summary>New lines from others and changed unread counts (the Mac's watch()).</summary>
    private void ChatWatch()
    {
        var s = _model.State;
        foreach (var l in s.Chat)
        {
            if (l.Id <= _chatLastLine || !ChatInbox.Counts(l, s.Session)) continue;
            Say("chat", ("scope", ChatDesktopLogic.Raw(l.Scope)), ("from", l.From), ("text", l.Text), ("id", l.Id.ToString()));
        }
        _chatLastLine = Math.Max(_chatLastLine, s.ChatSeq);
        var u = _model.Inbox.Unread;
        if (_chatLastUnread is { } last && SameCounts(last, u)) return;
        _chatLastUnread = u;
        var direct = u.Conversations.Where(kv => !kv.Key.IsRoom).Sum(kv => kv.Value);
        Say("unread", ("total", u.Total.ToString()), ("room", u.Count(Conversation.Room).ToString()), ("direct", direct.ToString()));
    }

    private static bool SameCounts(UnreadCounts a, UnreadCounts b) =>
        a.Conversations.Count == b.Conversations.Count && a.Conversations.All(kv => b.Count(kv.Key) == kv.Value);

    private async Task ChatSend(string text, ChatTarget to, string label)
    {
        var scope = to is ChatTarget.UserTarget ? "direct" : "channel";
        if (await _model.SendChat(text, to)) Say("sent", ("scope", scope), ("to", label), ("text", text));
        else Error($"sending to {label} failed");
    }
}
