// Keys as GTK reports them, turned into the KeyboardEvent.code strings the
// settings store ("Space", "KeyF", "ShiftLeft": Neo.Core KeyCodes). A GDK
// key event carries the hardware keycode, which on Linux (X11 and Wayland,
// through xkb) is the evdev scancode plus 8: a physical position, as
// KeyboardEvent.code is. So the table maps evdev codes
// (linux/input-event-codes.h) to code names, layout-independent like the
// web's. Pure: tested on any OS.

using Neo.Core;

namespace Neo.Linux.App;

public static class GdkKeys
{
    /// <summary>xkb keycodes are evdev codes + 8.</summary>
    public const uint XkbOffset = 8;

    // GdkModifierType bits.
    public const uint ShiftMask = 1 << 0;
    public const uint LockMask = 1 << 1;
    public const uint ControlMask = 1 << 2;
    public const uint AltMask = 1 << 3;
    public const uint SuperMask = 1 << 26;
    public const uint MetaMask = 1 << 28;

    /// <summary>evdev KEY_* -> KeyboardEvent.code.</summary>
    public static readonly IReadOnlyDictionary<uint, string> CodeByEvdev = Build();

    private static Dictionary<uint, string> Build()
    {
        var m = new Dictionary<uint, string>
        {
            [1] = "Escape", [12] = "Minus", [13] = "Equal", [14] = "Backspace", [15] = "Tab",
            [26] = "BracketLeft", [27] = "BracketRight", [28] = "Enter", [29] = "ControlLeft",
            [39] = "Semicolon", [40] = "Quote", [41] = "Backquote", [42] = "ShiftLeft", [43] = "Backslash",
            [51] = "Comma", [52] = "Period", [53] = "Slash", [54] = "ShiftRight", [55] = "NumpadMultiply",
            [56] = "AltLeft", [57] = "Space", [58] = "CapsLock", [69] = "NumLock", [70] = "ScrollLock",
            [71] = "Numpad7", [72] = "Numpad8", [73] = "Numpad9", [74] = "NumpadSubtract",
            [75] = "Numpad4", [76] = "Numpad5", [77] = "Numpad6", [78] = "NumpadAdd",
            [79] = "Numpad1", [80] = "Numpad2", [81] = "Numpad3", [82] = "Numpad0", [83] = "NumpadDecimal",
            [86] = "IntlBackslash", [87] = "F11", [88] = "F12", [96] = "NumpadEnter", [97] = "ControlRight",
            [98] = "NumpadDivide", [99] = "PrintScreen", [100] = "AltRight", [102] = "Home", [103] = "ArrowUp",
            [104] = "PageUp", [105] = "ArrowLeft", [106] = "ArrowRight", [107] = "End", [108] = "ArrowDown",
            [109] = "PageDown", [110] = "Insert", [111] = "Delete", [113] = "AudioVolumeMute",
            [114] = "AudioVolumeDown", [115] = "AudioVolumeUp", [117] = "NumpadEqual", [119] = "Pause",
            [125] = "MetaLeft", [126] = "MetaRight", [127] = "ContextMenu",
            [163] = "MediaTrackNext", [164] = "MediaPlayPause", [165] = "MediaTrackPrevious", [166] = "MediaStop",
        };
        // The digit row: KEY_1..KEY_9 = 2..10, KEY_0 = 11.
        for (uint d = 1; d <= 9; d++) m[1 + d] = $"Digit{d}";
        m[11] = "Digit0";
        // The letter rows, by position (QWERTY names, as KeyboardEvent.code).
        Row(m, 16, "QWERTYUIOP");
        Row(m, 30, "ASDFGHJKL");
        Row(m, 44, "ZXCVBNM");
        for (uint n = 1; n <= 10; n++) m[58 + n] = $"F{n}";
        // F13..F24 = 183..194.
        for (uint n = 13; n <= 24; n++) m[170 + n] = $"F{n}";
        return m;
    }

    private static void Row(Dictionary<uint, string> m, uint first, string letters)
    {
        for (var i = 0; i < letters.Length; i++) m[first + (uint)i] = $"Key{letters[i]}";
    }

    /// <summary>The code of a GDK hardware keycode (null for a key the table does not know).</summary>
    public static string? Code(uint gdkKeycode) =>
        gdkKeycode >= XkbOffset && CodeByEvdev.TryGetValue(gdkKeycode - XkbOffset, out var c) ? c : null;

    /// <summary>The modifiers held, from a GdkModifierType mask.</summary>
    public static KeyModifiers Modifiers(uint state)
    {
        var m = KeyModifiers.None;
        if ((state & ShiftMask) != 0) m |= KeyModifiers.Shift;
        if ((state & ControlMask) != 0) m |= KeyModifiers.Control;
        if ((state & AltMask) != 0) m |= KeyModifiers.Alt;
        if ((state & (SuperMask | MetaMask)) != 0) m |= KeyModifiers.Win;
        // LockMask is Caps Lock toggled on, not held: not a modifier here (as on Windows).
        return m;
    }

    /// <summary>
    /// The modifiers as they are after this event: GDK reports the state from
    /// before it, so a modifier key's own press is not in it yet (and its
    /// release still is).
    /// </summary>
    public static KeyModifiers After(string? code, uint state, bool down)
    {
        var m = Modifiers(state);
        if (code is not null && KeyCodes.Modifier(code) is { } own) m = down ? m | own : m & ~own;
        return m;
    }
}
