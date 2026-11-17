// The chat on the desktop (the Windows ChatDesktop.cs, the Mac's
// Notifications.swift): toasts for direct messages and mentions while you are
// away, the cues, and the launcher badge with the unread count. The main
// window's focus (what the inbox counts as read) is MainWindow's; test mode's
// "focus on|off" overrides it there.
//
//   - notifications: one per direct line or mention that arrives while away
//     (ChatInbox decides, so the rules are the Mac's), through
//     DesktopServices.Notify (GNotification, with the desktop integration).
//     Test mode reports each instead of posting it, unless NEO_TEST_NOTIFY=post
//     or its "notify post" asks for real ones;
//   - the cues (DesktopServices.Cues, PulseCuePlayer): the message cue by the
//     "Sound for new messages" setting, join and leave by the presence setting;
//   - the badge (DesktopServices.Badge, the Unity LauncherEntry): the inbox's
//     total unread, none at 0.
// Each piece the desktop does not have is reported as not done (posted=0,
// played=0, shown=0) and the app goes on.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class ChatDesktop : IDisposable
{
    private readonly AppModel _model;
    private readonly DesktopServices _desktop;
    private readonly MainWindow _window;
    private int _badgeShown = -1;

    /// <summary>The one there is (test mode's chat commands reach it here).</summary>
    public static ChatDesktop? Current { get; private set; }

    /// <summary>Post real notifications (always, outside test mode).</summary>
    public bool PostNotifications { get; set; }

    /// <summary>Whether this desktop can post notifications at all.</summary>
    public bool NotificationsSupported => _desktop.Notify is not null;

    /// <summary>Every effect as run: the effect, and whether it went out (a notification shown, a cue played).</summary>
    public event Action<ChatEffect, bool>? EffectRun;

    /// <summary>The badge's count changed (and whether the desktop took it).</summary>
    public event Action<int, bool>? BadgeChanged;

    /// <summary>A notification was clicked: its conversation, and whether it could be opened.</summary>
    public event Action<string, bool>? NotificationOpened;

    public ChatDesktop(AppModel model, DesktopServices desktop, MainWindow window, bool testMode)
    {
        _model = model;
        _desktop = desktop;
        _window = window;
        PostNotifications = !testMode || LaunchOptions.Value("NEO_TEST_NOTIFY") == "post";
        Current = this;
        _model.ChatEffectRaised += Perform;
        _model.PropertyChanged += OnModelChanged;
        UpdateBadge();
    }

    /// <summary>Test mode's "focus on|off": overrides the real focus while set (null: the real one).</summary>
    public bool? FocusOverride
    {
        get => _window.FocusOverride;
        set => _window.FocusOverride = value;
    }

    public int BadgeCount => Math.Max(0, _badgeShown);

    private void OnModelChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppModel.Inbox) or null) UpdateBadge();
    }

    private void UpdateBadge()
    {
        var n = _model.Inbox.Unread.Total;
        if (n == _badgeShown) return;
        _badgeShown = n;
        var ok = false;
        try
        {
            ok = _desktop.Badge is { } b && b.SetCount(n) >= 0;
        }
        catch (Exception e)
        {
            Log.Error("launcher badge", e);
        }
        BadgeChanged?.Invoke(n, ok);
    }

    private void Perform(ChatEffect e)
    {
        switch (e)
        {
            case ChatEffect.Sound(var s):
                var played = false;
                try
                {
                    played = _desktop.Cues?.Play(s) == true;
                }
                catch (Exception x)
                {
                    Log.Error("chat cue", x);
                }
                EffectRun?.Invoke(e, played);
                break;
            case ChatEffect.Notify(var n):
                var shown = false;
                if (PostNotifications && _desktop.Notify is { } notify)
                {
                    var channel = _model.SelfUser is { } me ? _model.State.Channels.Get(me.Channel)?.Name : null;
                    var text = ChatDesktopLogic.Text(n, channel);
                    try
                    {
                        shown = notify(text.Title, $"{text.Subtitle}\n{text.Body}", ChatDesktopLogic.Thread(n.Conversation));
                    }
                    catch (Exception x)
                    {
                        Log.Error("notification", x);
                    }
                }
                EffectRun?.Invoke(e, shown);
                break;
        }
    }

    /// <summary>A click on a notification (or test mode's stand-in): the window, on that conversation.</summary>
    public void Open(string thread)
    {
        var ok = true;
        if (ChatDesktopLogic.ConversationOf(thread) is { } c && !_model.OpenConversation(c))
        {
            ok = false;
            _model.ShowToast("They are no longer here.");
        }
        _window.Present();
        NotificationOpened?.Invoke(thread, ok);
    }

    public void Dispose()
    {
        if (Current == this) Current = null;
        _model.ChatEffectRaised -= Perform;
        _model.PropertyChanged -= OnModelChanged;
    }
}
