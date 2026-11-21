// What the GlobalShortcuts portal is told about a GlobalKeyPlan.Registration:
// an id (the registration's slot, "ptt" or "target-<id>"), a description the
// approval dialog shows, and a preferred trigger in the XDG shortcuts format
// (modifiers CTRL, ALT, SHIFT, LOGO joined by "+" before an XKB keysym name:
// "CTRL+SHIFT+space", "XF86Tools" for F13, "KP_5"). The portal may bind another trigger
// (the user picks it in the dialog); the id is what Activated reports. Pure.

using Neo.Core;

namespace Neo.Platform.Linux.Desktop;

public sealed record XdgShortcut(string Id, string Description, string? PreferredTrigger);

public static class XdgShortcuts
{
    /// <summary>The portal's shortcut for a registration (no preferred trigger when the key has no keysym here).</summary>
    public static XdgShortcut For(GlobalKeyPlan.Registration r)
    {
        var code = r.Action is GlobalKeyPlan.HotKeyAction.Binding b ? b.Code : KeyCodes.Code(r.VirtualKey);
        var description = r.Action is GlobalKeyPlan.HotKeyAction.PushToTalk ? "Push to talk" : $"Talk to voice target ({r.Label})";
        return new XdgShortcut(r.Slot, description, Trigger(code, r.Modifiers));
    }

    /// <summary>"CTRL+SHIFT+space" for a KeyboardEvent.code and its modifiers; null when the key has no keysym.</summary>
    public static string? Trigger(string? code, KeyModifiers modifiers)
    {
        if (code is null || Keysym(code) is not { } sym) return null;
        var parts = new List<string>(5);
        if (modifiers.HasFlag(KeyModifiers.Control)) parts.Add("CTRL");
        if (modifiers.HasFlag(KeyModifiers.Alt)) parts.Add("ALT");
        if (modifiers.HasFlag(KeyModifiers.Shift)) parts.Add("SHIFT");
        if (modifiers.HasFlag(KeyModifiers.Win)) parts.Add("LOGO");
        parts.Add(sym);
        return string.Join('+', parts);
    }

    private static readonly Dictionary<string, string> Named = new()
    {
        ["Space"] = "space", ["Enter"] = "Return", ["NumpadEnter"] = "KP_Enter", ["Tab"] = "Tab", ["Backspace"] = "BackSpace",
        ["Escape"] = "Escape", ["Insert"] = "Insert", ["Delete"] = "Delete", ["Home"] = "Home", ["End"] = "End",
        ["PageUp"] = "Page_Up", ["PageDown"] = "Page_Down", ["ArrowLeft"] = "Left", ["ArrowUp"] = "Up", ["ArrowRight"] = "Right",
        ["ArrowDown"] = "Down", ["Pause"] = "Pause", ["PrintScreen"] = "Print", ["ScrollLock"] = "Scroll_Lock", ["NumLock"] = "Num_Lock",
        ["CapsLock"] = "Caps_Lock", ["ContextMenu"] = "Menu",
        ["NumpadAdd"] = "KP_Add", ["NumpadSubtract"] = "KP_Subtract", ["NumpadMultiply"] = "KP_Multiply", ["NumpadDivide"] = "KP_Divide",
        ["NumpadDecimal"] = "KP_Decimal", ["NumpadEqual"] = "KP_Equal",
        ["Semicolon"] = "semicolon", ["Equal"] = "equal", ["Comma"] = "comma", ["Minus"] = "minus", ["Period"] = "period",
        ["Slash"] = "slash", ["Backquote"] = "grave", ["BracketLeft"] = "bracketleft", ["Backslash"] = "backslash",
        ["BracketRight"] = "bracketright", ["Quote"] = "apostrophe", ["IntlBackslash"] = "less",
        ["AudioVolumeMute"] = "XF86AudioMute", ["AudioVolumeDown"] = "XF86AudioLowerVolume", ["AudioVolumeUp"] = "XF86AudioRaiseVolume",
        ["MediaTrackNext"] = "XF86AudioNext", ["MediaTrackPrevious"] = "XF86AudioPrev", ["MediaStop"] = "XF86AudioStop",
        ["MediaPlayPause"] = "XF86AudioPlay",
        // F13..F23 do not type F13..F23 on Linux: xkeyboard-config's evdev
        // keymap (symbols/inet, "evdev") gives these keys XF86 keysyms, so a
        // trigger of "F13" names a keysym no key produces and GNOME cannot
        // grab it (the bind comes back empty). F19 and F24 keep their names.
        ["F13"] = "XF86Tools", ["F14"] = "XF86Launch5", ["F15"] = "XF86Launch6", ["F16"] = "XF86Launch7",
        ["F17"] = "XF86Launch8", ["F18"] = "XF86Launch9", ["F20"] = "XF86AudioMicMute", ["F21"] = "XF86TouchpadToggle",
        ["F22"] = "XF86TouchpadOn", ["F23"] = "XF86TouchpadOff",
    };

    /// <summary>The XKB keysym name of a KeyboardEvent.code on a US evdev layout ("KeyA" -> "a", "F13" -> "XF86Tools").</summary>
    public static string? Keysym(string code)
    {
        if (Named.TryGetValue(code, out var n)) return n;
        if (code.Length == 4 && code.StartsWith("Key", StringComparison.Ordinal) && char.IsAsciiLetterUpper(code[3]))
            return char.ToLowerInvariant(code[3]).ToString();
        if (code.Length == 6 && code.StartsWith("Digit", StringComparison.Ordinal) && char.IsAsciiDigit(code[5])) return code[5..];
        if (code.Length == 7 && code.StartsWith("Numpad", StringComparison.Ordinal) && char.IsAsciiDigit(code[6])) return "KP_" + code[6];
        if (code.Length is 2 or 3 && code[0] == 'F' && int.TryParse(code.AsSpan(1), out var f) && f is >= 1 and <= 24) return code;
        return null;
    }
}
