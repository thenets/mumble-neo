// The main window's keys into KeyRouter (the Mac's KeyMonitor.swift): every
// key down and up in the window, seen on the way in (PreviewKeyDown/Up on the
// content root, handled events too), so the push-to-talk key works whatever
// has focus, and Space held to talk does not also press a focused button.
// Keys pressed while a text box has focus are the text box's (a key already
// held is still let go). Deactivating the window lets go of its keys: their
// key-up would never arrive, and a stuck push-to-talk is an open microphone.

using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Neo.Core;
using Windows.System;

namespace Neo.App;

public sealed class WindowKeys : IDisposable
{
    private readonly KeyRouter _router;
    private readonly Window _window;
    private readonly UIElement _root;
    private readonly KeyEventHandler _down;
    private readonly KeyEventHandler _up;

    public WindowKeys(KeyRouter router, Window window, UIElement root)
    {
        _router = router;
        _window = window;
        _root = root;
        _down = OnDown;
        _up = OnUp;
        root.AddHandler(UIElement.PreviewKeyDownEvent, _down, true);
        root.AddHandler(UIElement.PreviewKeyUpEvent, _up, true);
        window.Activated += OnActivated;
        window.VisibilityChanged += OnVisibility;
    }

    /// <summary>The modifiers held now, as the recorder and the router see them.</summary>
    public static KeyModifiers Modifiers()
    {
        static bool Down(VirtualKey k) => InputKeyboardSource.GetKeyStateForCurrentThread(k).HasFlag(Windows.UI.Core.CoreVirtualKeyStates.Down);
        var m = KeyModifiers.None;
        if (Down(VirtualKey.Shift)) m |= KeyModifiers.Shift;
        if (Down(VirtualKey.Control)) m |= KeyModifiers.Control;
        if (Down(VirtualKey.Menu)) m |= KeyModifiers.Alt;
        if (Down(VirtualKey.LeftWindows) || Down(VirtualKey.RightWindows)) m |= KeyModifiers.Win;
        return m;
    }

    /// <summary>Whether a text field has focus in this element's window (typing: keys are its own).</summary>
    public static bool Typing(XamlRoot? root) =>
        root is not null && FocusManager.GetFocusedElement(root) is TextBox or RichEditBox or PasswordBox;

    private void OnDown(object sender, KeyRoutedEventArgs e)
    {
        var code = KeyRecorder.CodeOf(e);
        var used = _router.WindowKeyDown(code, Modifiers(), e.KeyStatus.WasKeyDown, Typing(_root.XamlRoot));
        // A modifier always passes on, so the rest of the window sees it held.
        if (used && code is not null && KeyCodes.Modifier(code) is null) e.Handled = true;
    }

    private void OnUp(object sender, KeyRoutedEventArgs e)
    {
        var code = KeyRecorder.CodeOf(e);
        if (_router.WindowKeyUp(code) && code is not null && KeyCodes.Modifier(code) is null) e.Handled = true;
    }

    private void OnActivated(object sender, WindowActivatedEventArgs e)
    {
        if (e.WindowActivationState == WindowActivationState.Deactivated) _router.WindowDeactivated();
    }

    private void OnVisibility(object sender, WindowVisibilityChangedEventArgs e)
    {
        if (!e.Visible) _router.WindowDeactivated();
    }

    public void Dispose()
    {
        _root.RemoveHandler(UIElement.PreviewKeyDownEvent, _down);
        _root.RemoveHandler(UIElement.PreviewKeyUpEvent, _up);
        _window.Activated -= OnActivated;
        _window.VisibilityChanged -= OnVisibility;
    }
}
