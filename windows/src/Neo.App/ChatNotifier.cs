// Chat notifications as Windows toasts (Windows App SDK AppNotificationManager,
// which works unpackaged: Register() writes the app's COM activator under
// HKCU for this exe). One toast per direct line or mention that arrives
// while away (ChatDesktop decides); a click calls back with the toast's
// "conversation" argument, on the UI thread.
//
// Clicking a toast while the app runs (in front, behind other windows or
// minimised) reaches NotificationInvoked in this process. A click after the
// app has quit starts a new one with an AppNotification activation; there is
// no session to open then, so that launch just opens the window (it is
// logged). Unregister() on quit, as Microsoft asks of unpackaged apps.

using Microsoft.UI.Dispatching;
using Microsoft.Windows.AppNotifications;
using Microsoft.Windows.AppNotifications.Builder;
using Neo.Core;

namespace Neo.App;

public sealed class ChatNotifier : IDisposable
{
    private readonly DispatcherQueue _queue = DispatcherQueue.GetForCurrentThread();
    private readonly Action<string> _clicked;
    private bool _registered;

    /// <summary>A toast was clicked: its conversation argument (ChatDesktopLogic.Thread), on the UI thread.</summary>
    public ChatNotifier(Action<string> clicked) => _clicked = clicked;

    public bool Registered => _registered;

    /// <summary>
    /// Whether this process can post toasts at all: not in an elevated
    /// unpackaged process (Windows App SDK refuses those), for one.
    /// </summary>
    public static bool Supported
    {
        get
        {
            try
            {
                return AppNotificationManager.IsSupported();
            }
            catch (Exception e)
            {
                Log.Error("notifications: IsSupported", e);
                return false;
            }
        }
    }

    /// <summary>The process runs elevated (as administrator).</summary>
    public static bool Elevated
    {
        get
        {
            using var id = System.Security.Principal.WindowsIdentity.GetCurrent();
            return new System.Security.Principal.WindowsPrincipal(id).IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
        }
    }

    /// <summary>Register with the notification platform (once; false when it is not available).</summary>
    public bool Register()
    {
        if (_registered) return true;
        try
        {
            if (!AppNotificationManager.IsSupported())
            {
                Log.Info($"notifications: not supported in this process (elevated: {Elevated})");
                return false;
            }
            var m = AppNotificationManager.Default;
            m.NotificationInvoked += OnInvoked;
            m.Register();
            _registered = true;
            LogLaunchActivation();
            return true;
        }
        catch (Exception e)
        {
            Log.Error("notifications: register", e);
            return false;
        }
    }

    /// <summary>
    /// Remove every toast this app has shown, on screen and in the notification
    /// center (test mode, before a run: a toast left by an earlier run would be
    /// the one on screen when "toast-click" clicks). False when it failed.
    /// </summary>
    public bool ClearAll()
    {
        if (!Register()) return false;
        try
        {
            return AppNotificationManager.Default.RemoveAllAsync().AsTask().Wait(TimeSpan.FromSeconds(3));
        }
        catch (Exception e)
        {
            Log.Error("notifications: remove all", e);
            return false;
        }
    }

    /// <summary>Post one toast; false when it could not be shown.</summary>
    public bool Post(NoticeText text, Conversation conversation, int lineId)
    {
        if (!Register()) return false;
        try
        {
            var thread = ChatDesktopLogic.Thread(conversation);
            var n = new AppNotificationBuilder()
                .AddArgument("conversation", thread)
                .AddText(text.Title)
                .AddText(text.Subtitle)
                .AddText(text.Body)
                // The app's own message cue plays (or not) by the settings.
                .MuteAudio()
                .BuildNotification();
            n.Group = thread.Length <= 64 ? thread : thread[..64];
            n.Tag = $"chat-{lineId}";
            AppNotificationManager.Default.Show(n);
            return n.Id != 0;
        }
        catch (Exception e)
        {
            Log.Error("notifications: show", e);
            return false;
        }
    }

    private void OnInvoked(AppNotificationManager sender, AppNotificationActivatedEventArgs args)
    {
        var thread = args.Arguments.TryGetValue("conversation", out var t) ? t : "";
        _queue.TryEnqueue(() => _clicked(thread));
    }

    /// <summary>This process was started by a click on a toast after the app had quit.</summary>
    private static void LogLaunchActivation()
    {
        try
        {
            var a = Microsoft.Windows.AppLifecycle.AppInstance.GetCurrent().GetActivatedEventArgs();
            if (a.Kind == Microsoft.Windows.AppLifecycle.ExtendedActivationKind.AppNotification)
                Log.Info("notifications: started from a toast; no session to open it in");
        }
        catch (Exception e)
        {
            Log.Error("notifications: activation", e);
        }
    }

    public void Dispose()
    {
        if (!_registered) return;
        _registered = false;
        try
        {
            AppNotificationManager.Default.NotificationInvoked -= OnInvoked;
            AppNotificationManager.Default.Unregister();
        }
        catch (Exception e)
        {
            Log.Error("notifications: unregister", e);
        }
    }
}
