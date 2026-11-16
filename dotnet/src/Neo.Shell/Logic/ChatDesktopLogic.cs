// The pure parts of the chat on the desktop (ChatDesktop.cs), a port of the
// rules in macos/Sources/NeoApp/Notifications.swift: what counts as the main
// window having focus, the text and the argument of a notification, and how
// a notification's click finds its conversation again. Compiled into
// dotnet/tests/Neo.Shell.Tests so it is checked on the host.

using Neo.Core;

namespace Neo.Shell;

/// <summary>A toast's text: the sender, the line under it, the message.</summary>
public sealed record NoticeText(string Title, string Subtitle, string Body);

public static class ChatDesktopLogic
{
    /// <summary>
    /// The window counts as focused (what is on screen is read) when it is the
    /// active window, shown and not minimised; test mode's override wins.
    /// </summary>
    public static bool Focused(bool? overrideValue, bool active, bool visible, bool minimized) =>
        overrideValue ?? (active && visible && !minimized);

    /// <summary>The argument a toast carries back on a click: "room" or "direct:&lt;key&gt;" (the Mac's thread id).</summary>
    public static string Thread(Conversation c) => c.DirectKey is { } key ? "direct:" + key : "room";

    /// <summary>The conversation a toast's argument names (null when it names none).</summary>
    public static Conversation? ConversationOf(string? thread)
    {
        if (thread == "room") return Conversation.Room;
        if (thread is not null && thread.StartsWith("direct:", StringComparison.Ordinal) && thread.Length > "direct:".Length)
            return Conversation.Direct(thread["direct:".Length..]);
        return null;
    }

    /// <summary>The toast for a notice: as the Mac's (title the sender, then where, then the plain text).</summary>
    public static NoticeText Text(ChatNotice n, string? channelName) => new(
        n.From,
        n.Kind == ChatNoticeKind.Direct ? "Direct message" : "Mentioned you in " + (channelName is { Length: > 0 } c ? c : "the channel"),
        Markdown.PlainText(n.Text));

    /// <summary>The kind as test mode says it.</summary>
    public static string Raw(ChatNoticeKind k) => k == ChatNoticeKind.Direct ? "direct" : "mention";

    public static string Raw(ChatSound s) => s.ToString().ToLowerInvariant();

    public static string Raw(ChatScope s) => s.ToString().ToLowerInvariant();
}
