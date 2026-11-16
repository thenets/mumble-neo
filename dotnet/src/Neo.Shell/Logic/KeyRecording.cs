// What a key event means to a key recorder (Windows: KeyRecorder.cs draws it):
// VoiceSettings.swift KeyRecorder.record and VoiceTargetsEditor.swift
// KeyCatcher. Pure: tested on any OS (dotnet/tests/Neo.Shell.Tests).

using Neo.Core;

namespace Neo.Shell;

public static class KeyRecording
{
    public enum Kind { Code, Accelerator, Binding }

    /// <summary>What a key event means to the recorder.</summary>
    public abstract record Outcome
    {
        private Outcome() { }

        public sealed record Value(string Key) : Outcome;
        public sealed record Cancel : Outcome;
        public sealed record Clear : Outcome;
        /// <summary>Keep listening (a modifier on its own for an accelerator).</summary>
        public sealed record Wait : Outcome;
        /// <summary>Not a key that can be used.</summary>
        public sealed record Refuse : Outcome;
    }

    /// <summary>What a key event means to the recorder (pure; VoiceSettings.swift KeyRecorder.record).</summary>
    public static Outcome Record(string? code, bool isKeyDown, KeyModifiers modifiers, Kind kind)
    {
        if (code is null) return isKeyDown ? new Outcome.Refuse() : new Outcome.Wait();
        var plain = (modifiers & (KeyModifiers.Shift | KeyModifiers.Control | KeyModifiers.Alt | KeyModifiers.Win)) == 0;
        if (isKeyDown && code == "Escape" && plain) return new Outcome.Cancel();
        switch (kind)
        {
            case Kind.Code:
                // A modifier key on its own is a fine push-to-talk key: taken when it comes up alone.
                if (!isKeyDown)
                {
                    return KeyCodes.Modifier(code) is { } m && modifiers.HasFlag(m) && m != KeyModifiers.CapsLock && m != KeyModifiers.Function
                        ? new Outcome.Value(code)
                        : new Outcome.Wait();
                }
                return KeyCodes.Modifier(code) is not null ? new Outcome.Wait() : new Outcome.Value(code);
            case Kind.Binding:
                if (!isKeyDown) return new Outcome.Wait();
                if (code == "Tab") return new Outcome.Cancel();
                if ((code == "Backspace" || code == "Delete") && plain) return new Outcome.Clear();
                return KeyCodes.Modifier(code) is null ? new Outcome.Value(code) : new Outcome.Wait();
            default:
                if (!isKeyDown) return new Outcome.Wait();
                return Accelerator.FromKey(code, modifiers) is { } acc ? new Outcome.Value(acc) : KeyCodes.Modifier(code) is not null
                    ? new Outcome.Wait()
                    : new Outcome.Refuse();
        }
    }
}
