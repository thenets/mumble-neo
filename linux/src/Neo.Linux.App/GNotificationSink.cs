// Neo.Platform.Linux's INotificationSink over GNotification, through
// Gir.Core's Gio (moved here from lane B's NeoDesktopSpike): each
// DesktopNotification becomes a Gio.Notification sent through the app's
// GApplication (gnome-shell's org.gtk.Notifications, the Notification portal
// in a Flatpak), its default action and buttons detailed app actions with a
// string target; the same id replaces an earlier one. A click runs the app
// action "open-conversation" (Install), which ChatNotifications.Activate
// turns into the conversation. gnome-shell shows notifications only from an
// app with an installed <app id>.desktop (the packages ship one; the VM suite
// installs one for the dev build).

using Neo.Platform.Linux.Desktop;

namespace Neo.Linux.App;

public sealed class GNotificationSink(Gio.Application app) : INotificationSink
{
    /// <summary>Add the app action a notification click runs; activations go to the handler (on the GLib main loop).</summary>
    public static void Install(Gio.Application app, Func<string, string?, bool> activate)
    {
        var action = Gio.SimpleAction.New(ChatNotifications.ActionName, GLib.VariantType.New("s"));
        action.OnActivate += (_, args) =>
        {
            nuint len = 0;
            var target = args.Parameter?.GetString(out len);
            activate(ChatNotifications.DetailedAction, target);
        };
        app.AddAction(action);
    }

    public bool Send(DesktopNotification n)
    {
        if (!app.GetIsRegistered()) return false;
        var g = Gio.Notification.New(n.Title);
        g.SetBody(n.Body);
        g.SetPriority(n.Priority switch
        {
            NotificationPriority.Low => Gio.NotificationPriority.Low,
            NotificationPriority.High => Gio.NotificationPriority.High,
            NotificationPriority.Urgent => Gio.NotificationPriority.Urgent,
            _ => Gio.NotificationPriority.Normal,
        });
        if (n.Category is { } c) g.SetCategory(c);
        g.SetDefaultActionAndTarget(n.DefaultAction, GLib.Variant.NewString(n.DefaultTarget));
        foreach (var b in n.Buttons) g.AddButtonWithTarget(b.Label, b.Action, GLib.Variant.NewString(b.Target));
        app.SendNotification(n.Id, g);
        return true;
    }

    public void Withdraw(string id) => app.WithdrawNotification(id);
}
