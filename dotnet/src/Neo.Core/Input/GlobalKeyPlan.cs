// Which global hot keys the settings ask for (Neo.Platform's keyboard hook
// watches them): the global push-to-talk accelerator, and the voice-target
// keys that do not type text on their own. A port of
// macos/Sources/NeoKit/Input/GlobalKeyPlan.swift, with Windows virtual keys
// and RegisterHotKey's modifier mask instead of Carbon's. Pure, for the tests.

namespace Neo.Core;

public static class GlobalKeyPlan
{
    /// <summary>What a registered hot key does.</summary>
    public abstract record HotKeyAction
    {
        private HotKeyAction() { }

        public sealed record PushToTalk : HotKeyAction;
        public sealed record Binding(string Code) : HotKeyAction;
    }

    public sealed record Registration(
        /// <summary>1 for push to talk, 100 + id for a voice target (RegisterHotKey's id).</summary>
        uint Id,
        /// <summary>VK_* virtual key.</summary>
        int VirtualKey,
        /// <summary>The modifiers that must be held.</summary>
        KeyModifiers Modifiers,
        HotKeyAction Action,
        /// <summary>For the error message ("F13", "Ctrl+Shift+Space").</summary>
        string Label,
        /// <summary>The TransmitKeys.RegistrationErrors key ("ptt", "target-&lt;id&gt;").</summary>
        string Slot)
    {
        /// <summary>RegisterHotKey's fsModifiers (MOD_ALT, MOD_CONTROL, MOD_SHIFT, MOD_WIN).</summary>
        public uint Win32Modifiers => Modifiers.Win32Mask();
    }

    /// <summary>The hot keys the settings ask for, and why some cannot be (by slot). Nothing while the key recorder listens.</summary>
    public static (List<Registration> Regs, Dictionary<string, string> Errors) Wanted(Settings s, bool recording)
    {
        var regs = new List<Registration>();
        var errors = new Dictionary<string, string>();
        if (recording) return (regs, errors);
        if (s.GlobalPttKey.Length > 0)
        {
            var (chord, error) = Accelerator.Parse(s.GlobalPttKey);
            if (chord?.VirtualKey is { } vk)
                regs.Add(new Registration(1, vk, chord.Modifiers, new HotKeyAction.PushToTalk(), Accelerator.Label(s.GlobalPttKey), "ptt"));
            else if (error is not null)
                errors["ptt"] = error.ToString();
        }
        foreach (var b in s.VoiceTargets)
        {
            if (b.Key.Length == 0 || Accelerator.CodeTypesText(b.Key)) continue;
            // A modifier key alone cannot be a hot key: window only.
            if (KeyCodes.Key(b.Key) is not { } k || KeyCodes.Modifier(b.Key) is not null) continue;
            regs.Add(new Registration(100 + (uint)b.Id, k, KeyModifiers.None, new HotKeyAction.Binding(b.Key), KeyCodes.Label(b.Key), $"target-{b.Id}"));
        }
        return (regs, errors);
    }
}
