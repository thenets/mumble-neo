// The few colours the product spends (design/design-system/DESIGN.md), as on
// the Mac (macos/Sources/NeoUI/Theme.swift): green means speaking and appears
// only on the ring around an avatar; the accent marks "you" and the primary
// action; red is for your own silenced states and destructive actions; amber
// for connection quality. Everything else is the system's own theme
// resources, so light and dark follow Windows. The accent also replaces
// SystemAccentColor (App.xaml), so accent buttons and toggles use it.

using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using Neo.Core;
using Windows.UI;

namespace Neo.App;

public static class Brand
{
    public static readonly Color Speaking = Rgb(0x3ba55d);
    public static readonly Color Accent = Rgb(0x5865f2);
    public static readonly Color Danger = Rgb(0xed4245);
    public static readonly Color Warn = Rgb(0xfaa61a);

    public static readonly SolidColorBrush SpeakingBrush = new(Speaking);
    public static readonly SolidColorBrush AccentBrush = new(Accent);
    public static readonly SolidColorBrush DangerBrush = new(Danger);
    public static readonly SolidColorBrush WarnBrush = new(Warn);
    public static readonly SolidColorBrush White = new(Colors.White);
    public static readonly SolidColorBrush Transparent = new(Colors.Transparent);

    public static Color Rgb(uint v, byte a = 0xff) =>
        Color.FromArgb(a, (byte)(v >> 16 & 0xff), (byte)(v >> 8 & 0xff), (byte)(v & 0xff));

    public static Color WithAlpha(Color c, double opacity) => Color.FromArgb((byte)Math.Round(opacity * 255), c.R, c.G, c.B);

    public static SolidColorBrush Brush(Color c, double opacity = 1) => new(WithAlpha(c, opacity));

    /// <summary>The identicon palette: a user is always the same colour.</summary>
    private static readonly uint[] Palette =
    [
        0x5865f2, 0x3ba55d, 0xfaa61a, 0xed4245, 0xeb459e, 0x9b59b6, 0x1abc9c, 0xe67e22, 0x3498db, 0xf1c40f, 0x16a085, 0xc0392b,
    ];

    /// <summary>The avatar colour for a user: from the fingerprint when known (stable across sessions), else the session id.</summary>
    public static Color Identicon(User user)
    {
        uint h = 0;
        if (user.Fingerprint is { } fp)
        {
            foreach (var b in System.Text.Encoding.UTF8.GetBytes(fp)) h = unchecked(h * 31 + b);
        }
        else
        {
            h = user.Session;
        }
        return Rgb(Palette[h % (uint)Palette.Length]);
    }

    /// <summary>One or two initials for an avatar.</summary>
    public static string Initials(string name)
    {
        var words = name.Split([' ', '_', '-', '.'], StringSplitOptions.RemoveEmptyEntries).Take(2);
        var s = string.Concat(words.Select(w => char.ConvertFromUtf32(char.ConvertToUtf32(w, 0))));
        return s.Length == 0 ? "?" : s.ToUpperInvariant();
    }

    /// <summary>
    /// The theme the views are built for (the main window's ActualTheme). A
    /// brush looked up in code is the one of this theme: Application.Resources
    /// alone would give the application's theme, not the window's.
    /// </summary>
    public static ElementTheme CurrentTheme { get; set; } = ElementTheme.Light;

    public static bool IsDark => CurrentTheme == ElementTheme.Dark;

    /// <summary>
    /// A theme resource brush for CurrentTheme. XamlControlsResources keeps
    /// its theme dictionaries in nested merged dictionaries
    /// (Common_themeresources and the rest), so the search goes down the whole
    /// tree; Application.Resources[key] would answer for the application's
    /// theme, which Windows fixed at launch and which a later Settings choice
    /// does not change.
    /// </summary>
    public static Brush Res(string key)
    {
        var dark = IsDark;
        lock (Cache)
        {
            if (Cache.TryGetValue((dark, key), out var cached)) return cached;
        }
        string[] themes = dark ? ["Dark", "Default"] : ["Light"];
        var b = Find(Application.Current.Resources, key, themes, 0) ?? (Brush)Application.Current.Resources[key];
        // A theme dictionary's SolidColorBrush often takes its colour by
        // {ThemeResource <key without Brush>}, and out of the tree that still
        // resolves for the application's theme: build the brush from the
        // colour of this theme instead (CardBackgroundFillColorDefaultBrush ->
        // CardBackgroundFillColorDefault).
        if (b is SolidColorBrush scb && key.EndsWith("Brush", StringComparison.Ordinal)
            && FindValue(Application.Current.Resources, key[..^5], themes, 0) is Color c)
            b = new SolidColorBrush(c) { Opacity = scb.Opacity };
        lock (Cache) Cache[(dark, key)] = b;
        return b;
    }

    private static readonly Dictionary<(bool Dark, string Key), Brush> Cache = new();

    /// <summary>
    /// Gives an element its own Light and Dark theme dictionaries holding
    /// these brush keys, each a brush of that theme's colour: theme resources
    /// on the element resolve for its own theme, where the shared brushes'
    /// {ThemeResource} colours stay on the application's.
    /// </summary>
    public static void ThemeBrushes(FrameworkElement element, params (string BrushKey, string ColorKey)[] keys)
    {
        foreach (var (theme, names) in new[] { ("Light", new[] { "Light" }), ("Dark", new[] { "Dark", "Default" }) })
        {
            var rd = new ResourceDictionary();
            foreach (var (brushKey, colorKey) in keys)
            {
                if (FindValue(Application.Current.Resources, colorKey, names, 0) is Color c) rd[brushKey] = new SolidColorBrush(c);
            }
            element.Resources.ThemeDictionaries[theme] = rd;
        }
    }

    private static Brush? Find(ResourceDictionary rd, string key, string[] themes, int depth) =>
        FindValue(rd, key, themes, depth) as Brush;

    /// <summary>The value under key in the first of these theme dictionaries that has it, anywhere in rd's merged tree.</summary>
    private static object? FindValue(ResourceDictionary rd, string key, string[] themes, int depth)
    {
        if (depth > 8) return null;
        foreach (var n in themes)
        {
            if (rd.ThemeDictionaries.TryGetValue(n, out var d) && d is ResourceDictionary td && td.TryGetValue(key, out var v))
                return v;
        }
        foreach (var md in rd.MergedDictionaries)
        {
            if (FindValue(md, key, themes, depth + 1) is { } v) return v;
        }
        return null;
    }

    /// <summary>
    /// A window drawn with the system title bar (Settings) gets it dark or
    /// light to match its content: the title bar otherwise follows Windows,
    /// not the app's own appearance choice.
    /// </summary>
    public static void ApplyCaption(Window window, bool dark)
    {
        var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(window);
        int on = dark ? 1 : 0;
        _ = DwmSetWindowAttribute(hwnd, DwmUseImmersiveDarkMode, ref on, sizeof(int));
    }

    private const int DwmUseImmersiveDarkMode = 20;

    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint hwnd, int attribute, ref int value, int size);

    public static Brush Secondary => Res("TextFillColorSecondaryBrush");
    public static Brush Tertiary => Res("TextFillColorTertiaryBrush");
    public static Brush Primary => Res("TextFillColorPrimaryBrush");
    public static Brush CardBackground => Res("CardBackgroundFillColorDefaultBrush");
    public static Brush CardStroke => Res("CardStrokeColorDefaultBrush");
    public static Brush Divider => Res("DividerStrokeColorDefaultBrush");
    public static Brush Subtle => Res("SubtleFillColorSecondaryBrush");
    public static Brush LayerBackground => Res("LayerFillColorDefaultBrush");
}

public static class Themes
{
    /// <summary>The stored appearance choice as an element theme (System: follow Windows).</summary>
    public static ElementTheme Element(ThemeChoice t) => t switch
    {
        ThemeChoice.Light => ElementTheme.Light,
        ThemeChoice.Dark => ElementTheme.Dark,
        _ => ElementTheme.Default,
    };

    /// <summary>A forced appearance (NEO_APPEARANCE, LaunchOptions.Appearance) as an element theme; null when none is forced.</summary>
    public static ElementTheme? Element(Appearance? a) => a switch
    {
        Appearance.Light => ElementTheme.Light,
        Appearance.Dark => ElementTheme.Dark,
        _ => null,
    };
}

/// <summary>Segoe Fluent Icons glyphs, named for what they stand for here (the Mac's SF Symbols).</summary>
public static class Glyph
{
    public const string Server = "\uE968";       // server.rack
    public const string Speaker = "\uE767";      // speaker.wave.2
    public const string SpeakerOff = "\uE74F";   // speaker.slash
    public const string Mic = "\uE720";          // mic
    public const string MicOff = "\uEC54";       // mic.slash
    public const string Headphones = "\uE7F6";   // headphones
    public const string HangUp = "\uE778";       // phone.down
    public const string Listen = "\uE8D6";       // ear (no ear glyph: a note)
    public const string Lock = "\uE72E";
    public const string Unlock = "\uE785";
    public const string Link = "\uE71B";
    public const string Star = "\uE735";
    public const string Record = "\uE7C8";
    public const string Screen = "\uE7F4";
    public const string Camera = "\uE714";      // video (camera video: the dock, badges, tiles, Settings > Video)
    public const string Settings = "\uE713";
    public const string People = "\uE716";
    public const string Person = "\uE77B";
    public const string Compose = "\uE70F";
    public const string Hash = "\uE8BD";         // number (a message bubble)
    public const string Tree = "\uE8FD";         // list.bullet.indent
    public const string Close = "\uE711";
    public const string Info = "\uE946";
    public const string Warning = "\uE7BA";
    public const string Error = "\uE783";
    public const string Wave = "\uE9D9";         // waveform
    public const string Wand = "\uE945";         // wand.and.stars (lightbulb-ish)
    public const string Hand = "\uE7EB";         // hand.raised
    public const string ChevronRight = "\uE76C";
    public const string Eye = "\uE890";
    public const string EyeOff = "\uED1A";
    public const string Key = "\uE8D7";
    public const string Keyboard = "\uE765";
    public const string Chat = "\uE8F2";
    public const string Palette = "\uE790";
    public const string Ticket = "\uE8EC";       // tag
    public const string Network = "\uE839";
    public const string Pulse = "\uE9D9";
    public const string Shield = "\uEA18";
    public const string Add = "\uE710";
    public const string Remove = "\uE738";
    public const string Copy = "\uE8C8";
    public const string Hammer = "\uE90F";       // repair
    public const string Members = "\uE8A0";      // sidebar.right
    public const string WaveHand = "\uE76E";     // hand.wave (emoji-ish)
    public const string Volume1 = "\uE993";
    public const string Volume3 = "\uE995";
    public const string Paperclip = "\uE723";
    public const string Avatar = "\uE77B";
}
