// The mic modes' names and hints. Pure: tested on any OS (dotnet/tests/Neo.Shell.Tests).

using Neo.Core;

namespace Neo.Shell;

/// <summary>The three mic modes, named once (VoiceSettings.swift MicModes, web settings/micModes.ts).</summary>
public static class MicModes
{
    public static readonly MicMode[] All = [MicMode.Vad, MicMode.Ptt, MicMode.PttMute];

    public static string Label(MicMode m) => m switch
    {
        MicMode.Vad => "Voice activity",
        MicMode.Ptt => "Push to talk",
        _ => "Push to talk and mute",
    };

    public static string Hint(MicMode m) => m switch
    {
        MicMode.Vad => "Sends when your voice crosses the open threshold.",
        MicMode.Ptt => "Sends only while you hold the key.",
        _ => "Like push to talk, and mutes you whenever the key is up.",
    };

    /// <summary>The voice dock's short hint: "sends when you speak", "hold Space".</summary>
    public static string ShortHint(MicMode m, string pttKey, string globalKey)
    {
        if (m == MicMode.Vad) return "sends when you speak";
        var keys = new List<string> { KeyCodes.Label(pttKey) };
        if (globalKey.Length > 0) keys.Add(Accelerator.Label(globalKey));
        return "hold " + string.Join(" or ", keys);
    }
}
