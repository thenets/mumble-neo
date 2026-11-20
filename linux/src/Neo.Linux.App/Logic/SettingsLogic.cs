// The Settings dialog's wording and small decisions (the Windows
// SettingsPanes.cs and KeyRecorder.cs keep theirs inline): what a key
// recorder shows, the notes under the voice processing and the global keys,
// a voice target's key edited in place. Pure: tested on any OS.

using Neo.Core;

namespace Neo.Linux.App;

public static class SettingsLogic
{
    /// <summary>Whether the voice processing runs (it does echo, noise and gain together).</summary>
    public static bool VoiceProcessing(Settings s) => s.EchoCancellation || s.NoiseSuppression != NoiseSuppression.Off;

    public static string ProcessingNote(Settings s) => (s.EchoCancellation, s.NoiseSuppression != NoiseSuppression.Off) switch
    {
        (true, true) => "The voice processing cancels echo, removes background noise and, if you like, levels your voice.",
        (false, false) => "The raw microphone, with no processing. Use headphones, or others hear themselves.",
        _ => "The voice processing cancels echo and removes noise together: while either is on, both apply.",
    };

    /// <summary>A key recorder's label when it is not listening.</summary>
    public static string RecorderLabel(KeyRecording.Kind kind, string value) => value.Length == 0
        ? (kind == KeyRecording.Kind.Binding ? "Not bound" : "None")
        : kind == KeyRecording.Kind.Accelerator ? Accelerator.Label(value) : KeyCodes.Label(value);

    /// <summary>A key recorder's label while it listens.</summary>
    public static string ListeningLabel(KeyRecording.Kind kind) =>
        kind == KeyRecording.Kind.Accelerator ? "Press keys… (Esc cancels)" : "Press a key… (Esc cancels)";

    /// <summary>A line under the global push-to-talk key: what went wrong, else a warning (tone "neo-danger" or "neo-warn"), else null.</summary>
    public static (string Text, bool Error)? GlobalPttNote(IReadOnlyDictionary<string, string> errors, string globalKey, string? globalFailure)
    {
        if (errors.TryGetValue("ptt", out var e)) return (e, true);
        if (globalKey.Length == 0 && globalFailure is not null) return ($"Keys outside the window are not available: {globalFailure}", false);
        if (globalKey.Length > 0 && Accelerator.TypesText(globalKey))
            return ($"“{Accelerator.Label(globalKey)}” types text: holding it to talk also types it into the app in front.", false);
        return null;
    }

    /// <summary>The push-to-talk group's footer.</summary>
    public static string PttFooter(MicMode mode, bool global) => mode == MicMode.Vad
        ? "Push to talk is off: the mic mode is Voice activity (Voice settings)."
        : global
            ? "Hold either key to talk. The global key works while another app is in front."
            : "Hold the key to talk while the window is in front.";

    /// <summary>The line under a voice target's key: its error, where it works, or nothing.</summary>
    public static string TargetNote(string key, string? error, bool global)
    {
        if (error is not null) return error;
        if (key.Length == 0) return "";
        if (Accelerator.CodeTypesText(key)) return "In the window only (the key types text)";
        return global ? "Everywhere" : "In the window only";
    }

    /// <summary>Settings with one voice target's key replaced (unchanged when the target is gone).</summary>
    public static Settings WithTargetKey(Settings s, int id, string key)
    {
        var list = s.VoiceTargets.ToList();
        var i = list.FindIndex(b => b.Id == id);
        if (i < 0) return s;
        list[i] = list[i] with { Key = key };
        return s with { VoiceTargets = list };
    }

    public static string TargetKey(Settings s, int id) => s.VoiceTargets.FirstOrDefault(b => b.Id == id)?.Key ?? "";

    /// <summary>"48 kHz, mono".</summary>
    public static string FormatOf(double rate, int channels) =>
        string.Create(System.Globalization.CultureInfo.InvariantCulture,
            $"{rate / 1000:0.#} kHz, {(channels == 1 ? "mono" : channels == 2 ? "stereo" : $"{channels} channels")}");

    /// <summary>The microphone's state as Diagnostics shows it ("open", "failed (denied)").</summary>
    public static string MicLabel(MicStatus mic) =>
        mic.State.ToString().ToLowerInvariant() + (mic.Problem is { } p ? $" ({p.ToString().ToLowerInvariant()})" : "");

    /// <summary>The server whose tokens the Tokens pane edits: the joined one, else the default.</summary>
    public static string TokensAddress(bool synced, string address, Settings s) => synced ? address : s.DefaultAddress;

    /// <summary>A server's tokens with one added (trimmed; nothing to add: null).</summary>
    public static IReadOnlyList<string>? AddToken(IReadOnlyList<string> tokens, string text)
    {
        var t = text.Trim();
        if (t.Length == 0 || tokens.Contains(t)) return null;
        return [.. tokens, t];
    }
}
