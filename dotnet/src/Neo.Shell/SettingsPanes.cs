// The Settings window's panes (macos/Sources/NeoUI/SettingsView.swift): their
// order, titles and which ones show live model state. Each shell draws them
// (Windows: Settings/SettingsWindow.cs, which adds the glyphs).

namespace Neo.Shell;

public enum SettingsPane { Profile, Voice, Playback, Video, Shortcuts, Chat, Appearance, Identity, Tokens, Connection, Diagnostics }

public static class SettingsPanes
{
    public static readonly SettingsPane[] All = Enum.GetValues<SettingsPane>();

    public static string Title(this SettingsPane p) => p switch
    {
        SettingsPane.Chat => "Text & Chat",
        _ => p.ToString(),
    };

    /// <summary>The panes that show live model state (redrawn when it changes).</summary>
    public static bool IsLive(this SettingsPane p) =>
        p is SettingsPane.Identity or SettingsPane.Tokens or SettingsPane.Connection or SettingsPane.Diagnostics;
}
