// INotificationSink over GNotification, through Gir.Core's Gio: what the GTK
// shell (Neo.Linux.App) can use as is with its Adw.Application. Each
// DesktopNotification becomes a Gio.Notification with its default action and
// buttons as detailed app actions carrying a string target; the same id
// replaces an earlier one. The application must be registered (running) and
// have an "open-conversation" action of parameter type "s" (Install).

using Neo.Platform.Linux.Desktop;

namespace NeoDesktopSpike;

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
