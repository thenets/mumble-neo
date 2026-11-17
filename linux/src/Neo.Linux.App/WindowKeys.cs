// The main window's keys into KeyRouter (the Windows WindowKeys.cs, the Mac's
// KeyMonitor.swift): every key down and up in the window, seen in the capture
// phase (before the focused widget), so the push-to-talk key works whatever
// has focus, and Space held to talk does not also press a focused button.
// Keys pressed while a text field has focus are the field's (a key already
// held is still let go). The window going inactive lets go of its keys:
// their key-up would never arrive, and a stuck push-to-talk is an open
// microphone.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class WindowKeys : IDisposable
{
    private readonly KeyRouter _router;
    private readonly Gtk.Window _window;
    private readonly Gtk.EventControllerKey _keys = Gtk.EventControllerKey.New();
    private readonly HashSet<string> _held = [];

    public WindowKeys(KeyRouter router, Gtk.Window window)
    {
        _router = router;
        _window = window;
        _keys.PropagationPhase = Gtk.PropagationPhase.Capture;
        _keys.OnKeyPressed += (_, e) => Down(e.Keycode, (uint)e.State);
        _keys.OnKeyReleased += (_, e) => Up(e.Keycode, (uint)e.State);
        window.AddController(_keys);
        window.OnNotify += OnNotify;
    }

    /// <summary>Whether a text field has focus in this window (typing: keys are its own).</summary>
    public static bool Typing(Gtk.Window window) =>
        window.GetFocus() is Gtk.Text or Gtk.TextView or Gtk.Editable;

    /// <summary>
    /// A key event as the window's controller would get it (test mode's
    /// "sendkey": GTK 4 cannot synthesise input, and Wayland lets no client
    /// inject it into another). The same path as a real key from here on.
    /// False when the code has no keycode.
    /// </summary>
    public bool Inject(string code, bool down)
    {
        if (GdkKeys.CodeByEvdev.FirstOrDefault(kv => kv.Value == code) is not { Value: not null } hit) return false;
        var keycode = hit.Key + GdkKeys.XkbOffset;
        if (down) Down(keycode, 0);
        else Up(keycode, 0);
        return true;
    }

    private bool Down(uint keycode, uint state)
    {
        var code = GdkKeys.Code(keycode);
        var repeat = code is not null && !_held.Add(code);
        // A dialog takes the keys: Settings (a key recorder in it) and the
        // DialogRoute dialogs are AdwDialogs drawn inside this window, and any
        // other window has its own focus.
        if (_window is Adw.ApplicationWindow { VisibleDialog: not null }) return false;
        if (_window.GetFocus() is { } f && f.GetRoot() is { } root && !ReferenceEquals(root, _window)) return false;
        var used = _router.WindowKeyDown(code, GdkKeys.After(code, state, true), repeat, Typing(_window));
        // A modifier always passes on, so the rest of the window sees it held.
        return used && code is not null && KeyCodes.Modifier(code) is null;
    }

    private void Up(uint keycode, uint state)
    {
        var code = GdkKeys.Code(keycode);
        if (code is not null) _held.Remove(code);
        _router.WindowKeyUp(code);
    }

    private void OnNotify(GObject.Object sender, GObject.Object.NotifySignalArgs e)
    {
        if (e.Pspec.GetName() is "is-active" or "visible" && !(_window.IsActive && _window.Visible))
        {
            _held.Clear();
            _router.WindowDeactivated();
        }
    }

    public void Dispose()
    {
        _window.OnNotify -= OnNotify;
        _window.RemoveController(_keys);
    }
}
