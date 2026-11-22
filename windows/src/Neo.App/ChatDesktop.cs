// The chat on the desktop (macos/Sources/NeoApp/Notifications.swift): whether
// the main window has focus (what the inbox counts as read), toasts for
// direct messages and mentions while you are away, the cues, and the
// taskbar badge with the unread count.
//
//   - focus: the main window active, shown and not minimised.
//     AppModel.WindowFocused follows it (test mode's "focus on|off" overrides),
//     and AppModel.WindowHidden (no camera pictures received after a while)
//     the shown and minimised part;
//   - notifications (ChatNotifier, AppNotificationManager): one per direct
//     line or mention that arrives while away (ChatInbox decides, so the
//     rules are the Mac's); a click opens that conversation and brings the
//     window forward. Test mode reports each instead of posting it, unless
//     NEO_TEST_NOTIFY=post or its "notify post" asks for real toasts;
//   - the cues (ChatSoundPlayer): the message cue by the "Sound for new
//     messages" setting (ChatInbox), join and leave by the presence setting
//     (AppModel);
//   - the badge (TaskbarBadge, the overlay icon on the taskbar button): the
//     inbox's total unread, none at 0 (the label caps at "9+" where the
//     Mac's dock says "99+": the overlay is 16 px).

using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Neo.Core;

namespace Neo.App;

public sealed class ChatDesktop : IDisposable
{
    private readonly AppModel _model;
    private readonly Window _window;
    private readonly nint _hwnd;
    private readonly ChatSoundPlayer _sounds = new();
    private readonly ChatNotifier _notifier;
    private IBadge? _badge;
    private bool _active = true;
    private bool? _focusOverride;
    private int _badgeShown = -1;

    /// <summary>The one there is (test mode's chat commands reach it here).</summary>
    public static ChatDesktop? Current { get; private set; }

    /// <summary>Post real toasts (always, outside test mode).</summary>
    public bool PostNotifications { get; set; }

    /// <summary>Remove this app's toasts (see ChatNotifier.ClearAll).</summary>
    public bool ClearNotifications() => _notifier.ClearAll();

    /// <summary>Every effect as run: the effect, and whether it went out (a toast shown, a cue played).</summary>
    public event Action<ChatEffect, bool>? EffectRun;

    /// <summary>The taskbar badge's count changed (and whether the taskbar took it).</summary>
    public event Action<int, bool>? BadgeChanged;

    /// <summary>A toast was clicked: its conversation, and whether it could be opened.</summary>
    public event Action<string, bool>? NotificationOpened;

    public ChatDesktop(AppModel model, Window window, nint hwnd, bool testMode)
    {
        _model = model;
        _window = window;
        _hwnd = hwnd;
        PostNotifications = !testMode || LaunchOptions.Value("NEO_TEST_NOTIFY") == "post";
        _notifier = new ChatNotifier(Open);
        Current = this;
        // Outside test mode the app registers at startup, so a click on a
        // toast from an earlier run (which starts the app) is taken.
        if (PostNotifications) _notifier.Register();
        _model.ChatEffectRaised += Perform;
        _model.PropertyChanged += OnModelChanged;
        _window.Activated += OnActivated;
        _window.VisibilityChanged += OnVisibilityChanged;
        _window.AppWindow.Changed += OnAppWindowChanged;
        UpdateFocus();
        UpdateBadge();
    }

    /// <summary>Test mode's "focus on|off": overrides the real focus while set (null: the real one).</summary>
    public bool? FocusOverride
    {
        get => _focusOverride;
        set
        {
            _focusOverride = value;
            UpdateFocus();
        }
    }

    public int BadgeCount => Math.Max(0, _badgeShown);

    private void OnActivated(object sender, WindowActivatedEventArgs e)
    {
        _active = e.WindowActivationState != WindowActivationState.Deactivated;
        UpdateFocus();
    }

    private void OnVisibilityChanged(object sender, WindowVisibilityChangedEventArgs e) => UpdateFocus();

    private void OnAppWindowChanged(AppWindow sender, AppWindowChangedEventArgs e)
    {
        if (e.DidPresenterChange || e.DidVisibilityChange || e.DidSizeChange) UpdateFocus();
    }

    private bool Minimized => _window.AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized };

    private void UpdateFocus()
    {
        var focused = ChatDesktopLogic.Focused(_focusOverride, _active, _window.AppWindow.IsVisible, Minimized);
        if (_model.WindowFocused != focused) _model.WindowFocused = focused;
        // Camera pictures stop arriving a while after the window is hidden to the tray or minimised.
        var hidden = !_window.AppWindow.IsVisible || Minimized;
        if (_model.WindowHidden != hidden) _model.WindowHidden = hidden;
    }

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
            _badge ??= new Neo.Platform.Shell.TaskbarBadge(_hwnd);
            ok = _badge.SetCount(n) >= 0;
        }
        catch (Exception e)
        {
            // No taskbar button yet, or no Explorer: the next change tries again.
            Log.Error("taskbar badge", e);
            _badge?.Dispose();
            _badge = null;
        }
        BadgeChanged?.Invoke(n, ok);
    }

    private void Perform(ChatEffect e)
    {
        switch (e)
        {
            case ChatEffect.Sound(var s):
                EffectRun?.Invoke(e, _sounds.Play(s));
                break;
            case ChatEffect.Notify(var n):
                var shown = false;
                if (PostNotifications)
                {
                    var channel = _model.SelfUser is { } me ? _model.State.Channels.Get(me.Channel)?.Name : null;
                    shown = _notifier.Post(ChatDesktopLogic.Text(n, channel), n.Conversation, n.LineId);
                }
                EffectRun?.Invoke(e, shown);
                break;
        }
    }

    /// <summary>A click on a toast (or test mode's stand-in): the window, on that conversation.</summary>
    public void Open(string thread)
    {
        var ok = true;
        if (ChatDesktopLogic.ConversationOf(thread) is { } c && !_model.OpenConversation(c))
        {
            ok = false;
            _model.ShowToast("They are no longer here.");
        }
        BringForward();
        NotificationOpened?.Invoke(thread, ok);
    }

    private void BringForward()
    {
        if (_window.AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } p) p.Restore();
        _window.AppWindow.Show();
        _window.Activate();
        SetForegroundWindow(_hwnd);
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(nint hwnd);

    public void Dispose()
    {
        if (Current == this) Current = null;
        _model.ChatEffectRaised -= Perform;
        _model.PropertyChanged -= OnModelChanged;
        _window.Activated -= OnActivated;
        _window.VisibilityChanged -= OnVisibilityChanged;
        _window.AppWindow.Changed -= OnAppWindowChanged;
        _notifier.Dispose();
        _badge?.Dispose();
        _badge = null;
    }
}
