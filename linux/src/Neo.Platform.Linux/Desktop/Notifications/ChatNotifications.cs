// Chat notifications on Linux, the toolkit-free half. The GTK shell sends
// them as GNotification through its GApplication (g_application_send_notification:
// gnome-shell's org.gtk.Notifications on the host, the Notification portal
// inside a Flatpak, org.freedesktop.Notifications elsewhere), which is why
// the sending side is an interface the shell implements (INotificationSink)
// and this library stays free of Gir.Core. The Windows counterpart is
// ChatNotifier (AppNotificationManager), the Mac's UNUserNotificationCenter.
//
// What a click does: each notification's default action, and its "Open"
// button, is the application action "app.open-conversation" with a string
// target, ChatDesktopLogic.Thread(conversation) ("room" or "direct:<key>").
// The shell registers a GSimpleAction "open-conversation" with parameter
// type "s" and hands its activations to Activate, which finds the
// conversation (ChatDesktopLogic.ConversationOf) and calls back. GNOME
// activates the action through org.freedesktop.Application.ActivateAction on
// the app's bus name, so a click works while the app runs; the app needs an
// installed .desktop file named after its application id, or gnome-shell
// drops the notification.
//
// Unavailable: the sink returns false (no GApplication registered, no
// notification server); Post returns that, as ChatNotifier.Post does.

using Neo.Core;
using Neo.Shell;

namespace Neo.Platform.Linux.Desktop;

public enum NotificationPriority { Low, Normal, High, Urgent }

/// <summary>A button on a notification: its label and the app action (with a string target) it runs.</summary>
public sealed record NotificationButton(string Label, string Action, string Target);

/// <summary>
/// One notification as GNotification takes it: an id (sending the same id
/// again replaces it), title, body, the default action ("app.&lt;name&gt;")
/// with its string target, buttons, priority and a freedesktop category.
/// </summary>
public sealed record DesktopNotification(
    string Id,
    string Title,
    string Body,
    string DefaultAction,
    string DefaultTarget,
    IReadOnlyList<NotificationButton> Buttons,
    NotificationPriority Priority = NotificationPriority.Normal,
    string? Category = null);

/// <summary>What sends notifications: the GTK shell over GNotification (and a fake in tests).</summary>
public interface INotificationSink
{
    /// <summary>Show it (replacing one with the same id); false when it could not be sent.</summary>
    bool Send(DesktopNotification notification);

    /// <summary>Take one back (a no-op when it is gone already).</summary>
    void Withdraw(string id);
}

public sealed class ChatNotifications(INotificationSink sink, Action<Conversation> open)
{
    /// <summary>The application action a click runs (registered on the GApplication with parameter type "s").</summary>
    public const string ActionName = "open-conversation";

    /// <summary>The detailed name GNotification takes ("app." + the action).</summary>
    public const string DetailedAction = "app." + ActionName;

    /// <summary>"im.received", the freedesktop category for an instant message.</summary>
    public const string Category = "im.received";

    private readonly List<string> _shown = [];

    /// <summary>The notification for a chat notice (ChatDesktopLogic.Text): the sender, then where and the text.</summary>
    public static DesktopNotification Make(NoticeText text, Conversation conversation, int lineId)
    {
        var thread = ChatDesktopLogic.Thread(conversation);
        var body = string.IsNullOrEmpty(text.Body) ? text.Subtitle : $"{text.Subtitle}\n{text.Body}";
        return new DesktopNotification(
            Id: $"chat-{lineId}",
            Title: text.Title,
            Body: body,
            DefaultAction: DetailedAction,
            DefaultTarget: thread,
            Buttons: [new NotificationButton("Open", DetailedAction, thread)],
            Priority: conversation.DirectKey is null ? NotificationPriority.Normal : NotificationPriority.High,
            Category: Category);
    }

    /// <summary>Post one notification; false when it could not be shown.</summary>
    public bool Post(NoticeText text, Conversation conversation, int lineId)
    {
        var n = Make(text, conversation, lineId);
        bool sent;
        try
        {
            sent = sink.Send(n);
        }
        catch (Exception e)
        {
            Log.Error("notifications: send", e);
            return false;
        }
        if (sent)
        {
            lock (_shown) _shown.Add(n.Id);
        }
        return sent;
    }

    /// <summary>
    /// An activation of the app action (on the UI thread): opens the
    /// conversation the target names. False when the action or target is not one of ours.
    /// </summary>
    public bool Activate(string action, string? target)
    {
        var name = action.StartsWith("app.", StringComparison.Ordinal) ? action[4..] : action;
        if (name != ActionName || ChatDesktopLogic.ConversationOf(target) is not { } c) return false;
        open(c);
        return true;
    }

    /// <summary>Take back every notification posted (the window came to the front, the session ended).</summary>
    public void WithdrawAll()
    {
        string[] ids;
        lock (_shown)
        {
            ids = [.. _shown];
            _shown.Clear();
        }
        foreach (var id in ids)
        {
            try
            {
                sink.Withdraw(id);
            }
            catch (Exception e)
            {
                Log.Error("notifications: withdraw", e);
            }
        }
    }
}
