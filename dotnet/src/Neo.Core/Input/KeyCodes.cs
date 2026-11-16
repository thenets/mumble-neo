// Keys as the settings store them: KeyboardEvent.code strings ("Space",
// "KeyF", "ShiftLeft", "F13"), the web client's names, so a settings blob
// means the same key on the web, the Mac and here. Windows reports a virtual
// key (VK_*) to a window and to a WH_KEYBOARD_LL hook; this table maps one
// to the other, for the in-window keys, the key recorder and the global
// hot keys. It replaces the Mac's kVK_* table
// (macos/Sources/NeoKit/Input/KeyCodes.swift). Pure: no Win32 calls (the
// VK_* values are fixed).
//
// KeyboardEvent.code names a physical position; a VK names what the key
// does under the current layout. For letters, digits, F-keys and the named
// keys they agree. The VK_OEM_* punctuation keys are mapped as on the US
// layout (where the codes take their names from), which is also what
// Chromium reports for those positions there.

namespace Neo.Core;

/// <summary>Modifier keys, as one flag set for the recorder, the key handling and the hot keys.</summary>
[Flags]
public enum KeyModifiers : byte
{
    None = 0,
    Shift = 1 << 0,
    Control = 1 << 1,
    /// <summary>Alt (the Mac's Option).</summary>
    Alt = 1 << 2,
    /// <summary>The Windows key (Electron's Super / Meta, the Mac's Command).</summary>
    Win = 1 << 3,
    CapsLock = 1 << 4,
    Function = 1 << 5,
}

public static class KeyModifiersExtensions
{
    /// <summary>RegisterHotKey's fsModifiers: MOD_ALT 0x1, MOD_CONTROL 0x2, MOD_SHIFT 0x4, MOD_WIN 0x8.</summary>
    public static uint Win32Mask(this KeyModifiers m)
    {
        uint v = 0;
        if (m.HasFlag(KeyModifiers.Alt)) v |= 0x1;
        if (m.HasFlag(KeyModifiers.Control)) v |= 0x2;
        if (m.HasFlag(KeyModifiers.Shift)) v |= 0x4;
        if (m.HasFlag(KeyModifiers.Win)) v |= 0x8;
        return v;
    }
}

public static class KeyCodes
{
    // The VK_* values the table and the callers use by name.
    public const int VkBack = 0x08, VkTab = 0x09, VkReturn = 0x0D, VkShift = 0x10, VkControl = 0x11, VkMenu = 0x12;
    public const int VkCapital = 0x14, VkEscape = 0x1B, VkSpace = 0x20, VkPrior = 0x21, VkNext = 0x22, VkEnd = 0x23;
    public const int VkHome = 0x24, VkLeft = 0x25, VkUp = 0x26, VkRight = 0x27, VkDown = 0x28, VkInsert = 0x2D;
    public const int VkDelete = 0x2E, VkClear = 0x0C, VkLWin = 0x5B, VkRWin = 0x5C, VkF1 = 0x70, VkF24 = 0x87;
    public const int VkLShift = 0xA0, VkRShift = 0xA1, VkLControl = 0xA2, VkRControl = 0xA3, VkLMenu = 0xA4, VkRMenu = 0xA5;

    /// <summary>VK_* -> KeyboardEvent.code (the left/right modifier VKs a low-level hook reports).</summary>
    public static readonly IReadOnlyDictionary<int, string> CodeByKey = Build();

    private static Dictionary<int, string> Build()
    {
        var m = new Dictionary<int, string>
        {
            [VkBack] = "Backspace", [VkTab] = "Tab", [VkReturn] = "Enter", [0x13] = "Pause", [VkCapital] = "CapsLock",
            [VkEscape] = "Escape", [VkSpace] = "Space", [VkPrior] = "PageUp", [VkNext] = "PageDown", [VkEnd] = "End",
            [VkHome] = "Home", [VkLeft] = "ArrowLeft", [VkUp] = "ArrowUp", [VkRight] = "ArrowRight", [VkDown] = "ArrowDown",
            [0x2C] = "PrintScreen", [VkInsert] = "Insert", [VkDelete] = "Delete",
            [VkLWin] = "MetaLeft", [VkRWin] = "MetaRight", [0x5D] = "ContextMenu",
            [0x6A] = "NumpadMultiply", [0x6B] = "NumpadAdd", [0x6D] = "NumpadSubtract", [0x6E] = "NumpadDecimal",
            [0x6F] = "NumpadDivide", [0x90] = "NumLock", [0x91] = "ScrollLock",
            [VkLShift] = "ShiftLeft", [VkRShift] = "ShiftRight", [VkLControl] = "ControlLeft", [VkRControl] = "ControlRight",
            [VkLMenu] = "AltLeft", [VkRMenu] = "AltRight",
            [0xAD] = "AudioVolumeMute", [0xAE] = "AudioVolumeDown", [0xAF] = "AudioVolumeUp",
            [0xB0] = "MediaTrackNext", [0xB1] = "MediaTrackPrevious", [0xB2] = "MediaStop", [0xB3] = "MediaPlayPause",
            // VK_OEM_*, as on the US layout.
            [0xBA] = "Semicolon", [0xBB] = "Equal", [0xBC] = "Comma", [0xBD] = "Minus", [0xBE] = "Period", [0xBF] = "Slash",
            [0xC0] = "Backquote", [0xDB] = "BracketLeft", [0xDC] = "Backslash", [0xDD] = "BracketRight", [0xDE] = "Quote",
            [0xE2] = "IntlBackslash",
        };
        for (var d = 0; d <= 9; d++)
        {
            m[0x30 + d] = $"Digit{d}";
            m[0x60 + d] = $"Numpad{d}";
        }
        for (var c = 'A'; c <= 'Z'; c++) m[c] = $"Key{c}";
        for (var n = 1; n <= 24; n++) m[VkF1 + n - 1] = $"F{n}";
        return m;
    }

    /// <summary>KeyboardEvent.code -> VK_* (NumpadEnter is VK_RETURN, told apart by the extended flag).</summary>
    public static readonly IReadOnlyDictionary<string, int> KeyByCode = BuildReverse();

    private static Dictionary<string, int> BuildReverse()
    {
        var r = CodeByKey.ToDictionary(p => p.Value, p => p.Key);
        r["NumpadEnter"] = VkReturn;
        return r;
    }

    /// <summary>
    /// The code of a key event: its VK and, from the event, whether it is an
    /// extended key (KF_EXTENDED / LLKHF_EXTENDED). The extended flag tells the
    /// numpad's Enter from the main one, the right Ctrl and Alt from the left
    /// ones (for the generic VK_CONTROL / VK_MENU a window gets), and the
    /// dedicated navigation keys from the numpad's with Num Lock off.
    /// </summary>
    public static string? Code(int vk, bool extended = false)
    {
        switch (vk)
        {
            case VkReturn: return extended ? "NumpadEnter" : "Enter";
            case VkShift: return "ShiftLeft";
            case VkControl: return extended ? "ControlRight" : "ControlLeft";
            case VkMenu: return extended ? "AltRight" : "AltLeft";
            case VkClear when !extended: return "Numpad5";
        }
        if (!extended)
        {
            // Num Lock off: the numpad sends navigation VKs without the extended flag.
            var numpad = vk switch
            {
                VkInsert => "Numpad0", VkEnd => "Numpad1", VkDown => "Numpad2", VkNext => "Numpad3", VkLeft => "Numpad4",
                VkRight => "Numpad6", VkHome => "Numpad7", VkUp => "Numpad8", VkPrior => "Numpad9", VkDelete => "NumpadDecimal",
                _ => null,
            };
            if (numpad is not null) return numpad;
        }
        return CodeByKey.TryGetValue(vk, out var c) ? c : null;
    }

    public static int? Key(string code) => KeyByCode.TryGetValue(code, out var k) ? k : null;

    /// <summary>The modifier a modifier key's code stands for.</summary>
    public static KeyModifiers? Modifier(string code) => code switch
    {
        "ShiftLeft" or "ShiftRight" => KeyModifiers.Shift,
        "ControlLeft" or "ControlRight" => KeyModifiers.Control,
        "AltLeft" or "AltRight" => KeyModifiers.Alt,
        "MetaLeft" or "MetaRight" => KeyModifiers.Win,
        "CapsLock" => KeyModifiers.CapsLock,
        "Fn" => KeyModifiers.Function,
        _ => null,
    };

    private static readonly Dictionary<string, string> NumpadNames = new()
    {
        ["Add"] = "+", ["Subtract"] = "−", ["Multiply"] = "*", ["Divide"] = "/", ["Decimal"] = ".", ["Enter"] = "Enter", ["Equal"] = "=",
    };

    private static readonly Dictionary<string, string> Named = new()
    {
        ["Control"] = "Ctrl", ["Alt"] = "Alt", ["Meta"] = "Win", ["Shift"] = "Shift", ["Backquote"] = "`", ["Minus"] = "-",
        ["Equal"] = "=", ["BracketLeft"] = "[", ["BracketRight"] = "]", ["Backslash"] = "\\", ["Semicolon"] = ";", ["Quote"] = "'",
        ["Comma"] = ",", ["Period"] = ".", ["Slash"] = "/", ["ArrowUp"] = "↑", ["ArrowDown"] = "↓", ["ArrowLeft"] = "←",
        ["ArrowRight"] = "→", ["Escape"] = "Esc", ["CapsLock"] = "Caps Lock", ["PageUp"] = "Page Up", ["PageDown"] = "Page Down",
        ["PrintScreen"] = "Print Screen", ["ScrollLock"] = "Scroll Lock", ["NumLock"] = "Num Lock", ["ContextMenu"] = "Menu",
        ["IntlBackslash"] = "\\ (102nd key)",
    };

    /// <summary>"Space", "F", "Left Shift", "Num 5" (web hotkeys.ts keyLabel), with Windows' names for the modifiers.</summary>
    public static string Label(string code)
    {
        if (code.Length == 0) return "none";
        if (code.StartsWith("Key", StringComparison.Ordinal) && code.Length == 4) return code[3..];
        if (code.StartsWith("Digit", StringComparison.Ordinal) && code.Length == 6) return code[5..];
        if (code.StartsWith("Numpad", StringComparison.Ordinal))
        {
            var rest = code[6..];
            return "Num " + NumpadNames.GetValueOrDefault(rest, rest);
        }
        var side = "";
        var b = code;
        if (code.EndsWith("Left", StringComparison.Ordinal) && code != "ArrowLeft")
        {
            side = "Left ";
            b = code[..^4];
        }
        else if (code.EndsWith("Right", StringComparison.Ordinal) && code != "ArrowRight")
        {
            side = "Right ";
            b = code[..^5];
        }
        return side + Named.GetValueOrDefault(b, b);
    }
}
