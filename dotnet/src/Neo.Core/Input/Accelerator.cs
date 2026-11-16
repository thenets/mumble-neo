// The global push-to-talk key as an Electron accelerator ("Control+Shift+Space",
// "F13"), the shape globalPttKey has in the shared settings: recorded from a
// key press in Settings, shown back as "Ctrl+Shift+Space", and parsed into a
// key and modifiers for the global hot key. A port of
// macos/Sources/NeoKit/Input/Accelerator.swift (web/src/desktop/accelerator.ts
// as on win32, desktop-tauri/src/ptt.rs parse as off macOS): the Windows key
// is recorded as "Super", CommandOrControl means Control.

namespace Neo.Core;

public static class Accelerator
{
    /// <summary>KeyboardEvent.code -> Electron key, for what is not a letter, digit or F-key.</summary>
    private static readonly Dictionary<string, string> NamedKeys = new()
    {
        ["Space"] = "Space", ["Tab"] = "Tab", ["CapsLock"] = "Capslock", ["NumLock"] = "Numlock", ["ScrollLock"] = "Scrolllock",
        ["Backspace"] = "Backspace", ["Delete"] = "Delete", ["Insert"] = "Insert", ["Enter"] = "Enter", ["NumpadEnter"] = "Enter",
        ["ArrowUp"] = "Up", ["ArrowDown"] = "Down", ["ArrowLeft"] = "Left", ["ArrowRight"] = "Right", ["Home"] = "Home", ["End"] = "End",
        ["PageUp"] = "PageUp", ["PageDown"] = "PageDown", ["Escape"] = "Escape", ["PrintScreen"] = "PrintScreen",
        ["NumpadDecimal"] = "numdec", ["NumpadAdd"] = "numadd", ["NumpadSubtract"] = "numsub", ["NumpadMultiply"] = "nummult",
        ["NumpadDivide"] = "numdiv", ["Minus"] = "-", ["Equal"] = "=", ["BracketLeft"] = "[", ["BracketRight"] = "]", ["Backslash"] = "\\",
        ["Semicolon"] = ";", ["Quote"] = "'", ["Comma"] = ",", ["Period"] = ".", ["Slash"] = "/", ["Backquote"] = "`",
        ["AudioVolumeUp"] = "VolumeUp", ["AudioVolumeDown"] = "VolumeDown", ["AudioVolumeMute"] = "VolumeMute",
        ["MediaTrackNext"] = "MediaNextTrack", ["MediaTrackPrevious"] = "MediaPreviousTrack", ["MediaStop"] = "MediaStop",
        ["MediaPlayPause"] = "MediaPlayPause",
    };

    /// <summary>The Electron key for a KeyboardEvent.code, or null (a modifier, or a key Electron has no name for).</summary>
    public static string? ElectronKey(string code)
    {
        if (code.StartsWith("Key", StringComparison.Ordinal) && code.Length == 4 && char.IsAsciiLetterUpper(code[3])) return code[3..];
        if (code.StartsWith("Digit", StringComparison.Ordinal) && code.Length == 6 && char.IsAsciiDigit(code[5])) return code[5..];
        if (code.StartsWith("Numpad", StringComparison.Ordinal) && code.Length == 7 && char.IsAsciiDigit(code[6])) return "num" + code[6];
        if (FKey(code.ToLowerInvariant()) is not null && code[0] == 'F') return code;
        return NamedKeys.GetValueOrDefault(code);
    }

    /// <summary>F1...F24 (no leading zero) -> n.</summary>
    internal static int? FKey(string lower)
    {
        if (!lower.StartsWith('f') || lower.Length < 2 || lower.Length > 3) return null;
        var rest = lower[1..];
        if (rest.StartsWith('0') || !rest.All(char.IsAsciiDigit) || !int.TryParse(rest, out var n) || n < 1 || n > 24) return null;
        return n;
    }

    /// <summary>Whether a key is only a modifier (the recorder waits for the key that goes with it).</summary>
    public static bool IsModifierCode(string code)
    {
        if (code == "AltGraph") return true;
        foreach (var b in new[] { "Shift", "Control", "Alt", "Meta", "OS" })
        {
            if (code == b || code == b + "Left" || code == b + "Right") return true;
        }
        return code == "Fn";
    }

    /// <summary>
    /// The accelerator for a key press: its modifiers, then the key; null for
    /// a modifier on its own or an unnamed key. The Windows key is "Super".
    /// </summary>
    public static string? FromKey(string code, KeyModifiers modifiers)
    {
        if (IsModifierCode(code)) return null;
        if (ElectronKey(code) is not { } key) return null;
        var parts = new List<string>();
        if (modifiers.HasFlag(KeyModifiers.Control)) parts.Add("Control");
        if (modifiers.HasFlag(KeyModifiers.Alt)) parts.Add("Alt");
        if (modifiers.HasFlag(KeyModifiers.Shift)) parts.Add("Shift");
        if (modifiers.HasFlag(KeyModifiers.Win)) parts.Add("Super");
        parts.Add(key);
        return string.Join("+", parts);
    }

    /// <summary>Whether s is an accelerator Electron accepts (the settings' check).</summary>
    public static bool IsValid(string s) => SettingsCoercion.IsAccelerator(s);

    private static readonly Dictionary<string, string> ModifierLabels = new()
    {
        ["command"] = "Cmd", ["cmd"] = "Cmd", ["control"] = "Ctrl", ["ctrl"] = "Ctrl", ["commandorcontrol"] = "Ctrl",
        ["cmdorctrl"] = "Ctrl", ["alt"] = "Alt", ["option"] = "Alt", ["altgr"] = "AltGr", ["shift"] = "Shift",
        ["super"] = "Win", ["meta"] = "Win",
    };

    private static readonly Dictionary<string, string> KeyLabels = new()
    {
        ["numdec"] = "Num .", ["numadd"] = "Num +", ["numsub"] = "Num −", ["nummult"] = "Num *", ["numdiv"] = "Num /",
        ["plus"] = "+", ["capslock"] = "Caps Lock",
    };

    /// <summary>"Ctrl+Shift+Space", "Win+F5", "Num 5": how Settings names an accelerator on Windows (web, win32).</summary>
    public static string Label(string acc)
    {
        if (acc.Length == 0) return "none";
        var parts = acc.Split('+').ToList();
        var key = parts[^1];
        parts.RemoveAt(parts.Count - 1);
        var lower = key.ToLowerInvariant();
        var keyName = lower.StartsWith("num", StringComparison.Ordinal) && lower.Length == 4 && char.IsAsciiDigit(lower[3])
            ? "Num " + lower[3]
            : KeyLabels.GetValueOrDefault(lower, key.Length == 1 ? key.ToUpperInvariant() : key);
        return string.Join("+", parts.Select(p => ModifierLabels.GetValueOrDefault(p.ToLowerInvariant(), p)).Append(keyName));
    }

    /// <summary>
    /// Whether the accelerator is a key that types text with no Ctrl, Alt or
    /// Windows key: registered globally, it would stop that character working
    /// in every other app (Shift alone does not help).
    /// </summary>
    public static bool TypesText(string acc)
    {
        var parts = acc.Split('+').ToList();
        var key = parts[^1].ToLowerInvariant();
        parts.RemoveAt(parts.Count - 1);
        if (parts.Any(p => p.ToLowerInvariant() != "shift")) return false;
        if (key.Length == 1 && char.IsAscii(key[0]) && (char.IsLetterOrDigit(key[0]) || "-=[]\\;',./`".Contains(key[0]))) return true;
        return key is "space" or "plus";
    }

    /// <summary>Whether a KeyboardEvent.code types text on its own (a voice-target key that must not become a global hot key).</summary>
    public static bool CodeTypesText(string code)
    {
        if (ElectronKey(code) is not { } k || code is "Enter" or "NumpadEnter" or "Tab") return false;
        if (code.StartsWith("Numpad", StringComparison.Ordinal)) return true;
        return TypesText(k);
    }

    // parse (ptt.rs)

    public sealed record Chord(
        /// <summary>KeyboardEvent.code of the key.</summary>
        string Code,
        KeyModifiers Modifiers = KeyModifiers.None)
    {
        /// <summary>The Windows virtual key, or null for a key the VK table does not have.</summary>
        public int? VirtualKey => KeyCodes.Key(Code);
    }

    public enum ParseErrorKind { NotAKey, NotOnWindows }

    public sealed record ParseError(ParseErrorKind Kind, string Accelerator)
    {
        public override string ToString() => Kind == ParseErrorKind.NotAKey
            ? $"“{Accelerator}” is not a key the app understands"
            : $"“{Accelerator}” is not a key a Windows keyboard has";
    }

    private static KeyModifiers? Modifier(string part) => part switch
    {
        // ptt.rs off macOS: CommandOrControl is Control.
        "commandorcontrol" or "cmdorctrl" or "commandorctrl" or "cmdorcontrol" or "control" or "ctrl" => KeyModifiers.Control,
        "command" or "cmd" or "super" or "meta" => KeyModifiers.Win,
        "alt" or "option" or "altgr" => KeyModifiers.Alt,
        "shift" => KeyModifiers.Shift,
        _ => null,
    };

    private static readonly Dictionary<char, string> Punctuation = new()
    {
        ['-'] = "Minus", ['='] = "Equal", ['['] = "BracketLeft", [']'] = "BracketRight", ['\\'] = "Backslash", [';'] = "Semicolon",
        ['\''] = "Quote", [','] = "Comma", ['.'] = "Period", ['/'] = "Slash", ['`'] = "Backquote",
    };

    private static readonly Dictionary<string, string> NamedCodes = new()
    {
        ["space"] = "Space", ["tab"] = "Tab", ["capslock"] = "CapsLock", ["numlock"] = "NumLock", ["scrolllock"] = "ScrollLock",
        ["backspace"] = "Backspace", ["delete"] = "Delete", ["insert"] = "Insert", ["return"] = "Enter", ["enter"] = "Enter",
        ["up"] = "ArrowUp", ["down"] = "ArrowDown", ["left"] = "ArrowLeft", ["right"] = "ArrowRight", ["home"] = "Home", ["end"] = "End",
        ["pageup"] = "PageUp", ["pagedown"] = "PageDown", ["escape"] = "Escape", ["esc"] = "Escape", ["printscreen"] = "PrintScreen",
        ["numdec"] = "NumpadDecimal", ["numadd"] = "NumpadAdd", ["numsub"] = "NumpadSubtract", ["nummult"] = "NumpadMultiply",
        ["numdiv"] = "NumpadDivide", ["volumeup"] = "AudioVolumeUp", ["volumedown"] = "AudioVolumeDown",
        ["volumemute"] = "AudioVolumeMute", ["medianexttrack"] = "MediaTrackNext", ["mediaprevioustrack"] = "MediaTrackPrevious",
        ["mediastop"] = "MediaStop", ["mediaplaypause"] = "MediaPlayPause",
    };

    /// <summary>An Electron key name (any case) as a KeyboardEvent.code, plus any modifier it implies ("Plus" is Shift and "=").</summary>
    private static (string Code, KeyModifiers Implied)? Key(string name)
    {
        var lower = name.ToLowerInvariant();
        if (lower.Length == 1)
        {
            var c = lower[0];
            if (char.IsAsciiLetter(c)) return ("Key" + char.ToUpperInvariant(c), KeyModifiers.None);
            if (char.IsAsciiDigit(c)) return ($"Digit{c}", KeyModifiers.None);
            if (Punctuation.TryGetValue(c, out var p)) return (p, KeyModifiers.None);
            return null;
        }
        if (FKey(lower) is { } n) return ($"F{n}", KeyModifiers.None);
        if (lower.StartsWith("num", StringComparison.Ordinal) && lower.Length == 4 && char.IsAsciiDigit(lower[3]))
            return ($"Numpad{lower[3]}", KeyModifiers.None);
        if (lower == "plus") return ("Equal", KeyModifiers.Shift);
        return NamedCodes.TryGetValue(lower, out var code) ? (code, KeyModifiers.None) : null;
    }

    /// <summary>An accelerator as a chord: modifiers, then exactly one key. Exactly one of the two results is set.</summary>
    public static (Chord? Chord, ParseError? Error) Parse(string accelerator)
    {
        var parts = accelerator.Split('+').Select(p => p.Trim(' ', '\t')).ToList();
        var mods = KeyModifiers.None;
        foreach (var p in parts.Take(parts.Count - 1))
        {
            if (Modifier(p.ToLowerInvariant()) is not { } m) return (null, new ParseError(ParseErrorKind.NotAKey, accelerator));
            mods |= m;
        }
        if (Key(parts[^1]) is not { } k) return (null, new ParseError(ParseErrorKind.NotAKey, accelerator));
        var chord = new Chord(k.Code, mods | k.Implied);
        if (chord.VirtualKey is null) return (null, new ParseError(ParseErrorKind.NotOnWindows, accelerator));
        return (chord, null);
    }
}
