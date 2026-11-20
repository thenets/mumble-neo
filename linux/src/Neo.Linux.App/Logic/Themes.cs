// Which colour scheme the app asks libadwaita for: a forced appearance
// (NEO_APPEARANCE) wins, else the stored choice (System follows the desktop).
// Unlike WinUI, AdwStyleManager re-themes every window at runtime, so a
// Settings change applies at once. Pure: tested on any OS.

using Neo.Core;

namespace Neo.Linux.App;

public static class Themes
{
    public static Adw.ColorScheme Scheme(Appearance? forced, ThemeChoice stored) => forced switch
    {
        Appearance.Light => Adw.ColorScheme.ForceLight,
        Appearance.Dark => Adw.ColorScheme.ForceDark,
        _ => stored switch
        {
            ThemeChoice.Light => Adw.ColorScheme.ForceLight,
            ThemeChoice.Dark => Adw.ColorScheme.ForceDark,
            _ => Adw.ColorScheme.Default,
        },
    };
}
