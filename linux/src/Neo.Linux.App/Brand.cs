// The few colours the product spends (design/design-system/DESIGN.md, as on
// the Mac and Windows): green means speaking and appears only on the ring
// around an avatar; the accent marks "you" and the primary action; red is for
// your own silenced states and destructive actions; amber for connection
// quality and mentions. Everything else is libadwaita's own palette, so light
// and dark follow the desktop (or the app's choice, Themes). The accent also
// replaces libadwaita's, so suggested buttons and switches use it.

namespace Neo.Linux.App;

public static class Brand
{
    public const uint Speaking = 0x3ba55d;
    public const uint Accent = 0x5865f2;
    public const uint Danger = 0xed4245;
    public const uint Warn = 0xfaa61a;

    private const string Css = """
        :root { --accent-bg-color: #5865f2; --accent-fg-color: #ffffff; }
        .neo-accent { color: #5865f2; }
        .neo-danger { color: #ed4245; }
        .neo-warn { color: #e8960c; }
        .neo-speaking { color: #3ba55d; }
        .neo-pill { border-radius: 8px; padding: 0 6px 1px 6px; font-size: 11px; font-weight: bold; }
        .neo-pill.warn { background: alpha(#faa61a, 0.15); color: #c77c00; }
        .neo-unread { background: #5865f2; color: white; border-radius: 8px; min-width: 16px; min-height: 16px;
                      padding: 0 5px; font-size: 11px; font-weight: bold; }
        .neo-unread.mention { background: #faa61a; }
        .neo-dock { border-radius: 24px; padding: 6px 10px; margin: 0 12px 12px 12px; }
        .neo-dock button { min-height: 30px; }
        .neo-ptt { border-radius: 10px; padding: 2px 8px; background: alpha(currentColor, 0.08); font-size: 12px; font-weight: bold; }
        .neo-ptt.down { background: alpha(#3ba55d, 0.28); }
        .neo-toast { border-radius: 18px; padding: 4px 4px 4px 14px; margin-top: 10px; }
        .neo-tab { border-radius: 14px; padding: 2px 10px; min-height: 24px; }
        .neo-tab.selected { background: alpha(#5865f2, 0.14); box-shadow: inset 0 0 0 1px alpha(#5865f2, 0.35); }
        .neo-classic { background: alpha(#faa61a, 0.12); border-radius: 0; padding: 8px 14px; }
        .neo-mention { background: alpha(#faa61a, 0.12); box-shadow: inset 2px 0 0 #faa61a; border-radius: 6px; }
        .neo-welcome { border-radius: 10px; padding: 12px; margin: 6px 0; background: alpha(currentColor, 0.06); }
        .neo-mono-box { font-family: monospace; padding: 10px; border-radius: 8px; background: alpha(currentColor, 0.06); }
        .neo-section { font-size: 12px; font-weight: bold; opacity: 0.7; margin: 8px 0 4px 8px; }
        .neo-chat-title { font-size: 16px; font-weight: bold; }
        .neo-join-icon { background: #5865f2; color: white; border-radius: 18px; min-width: 72px; min-height: 72px; }
        .neo-composer { border-radius: 10px; background: alpha(currentColor, 0.05); box-shadow: inset 0 0 0 1px alpha(currentColor, 0.15); }
        .neo-composer textview, .neo-composer textview text { background: transparent; }
        .neo-menu-item { padding: 5px 10px; border-radius: 6px; min-height: 26px; }
        .neo-menu-item label.hint { opacity: 0.55; margin-left: 18px; font-size: 12px; }
        .neo-menu-note { font-size: 12px; opacity: 0.6; padding: 4px 10px; }
        .neo-sidebar { background: var(--sidebar-bg-color); }
        .neo-members { background: var(--sidebar-bg-color); }
        .neo-tree row { padding: 2px 6px; min-height: 28px; }
        .neo-list-row { border-radius: 6px; padding: 5px 8px; }
        .neo-list-row.selected { background: alpha(currentColor, 0.08); }
        .neo-day { font-size: 12px; font-weight: bold; opacity: 0.6; }
        .neo-system-line { opacity: 0.65; }
        .neo-transcript row, .neo-transcript > row { background: none; padding: 0; }
        .neo-transcript { background: none; }
        .neo-hangup { background: #ed4245; color: white; }
        .neo-hangup:hover { background: shade(#ed4245, 1.1); }
        .neo-avatar-picture { border-radius: 9999px; }
        .neo-camera-grid { margin: 8px 12px 4px 12px; }
        .neo-camera-tile { background: rgba(0, 0, 0, 0.88); border-radius: 10px; box-shadow: inset 0 0 0 1px alpha(white, 0.08); }
        .neo-camera-tile.focused { outline: 2px solid #5865f2; outline-offset: -2px; }
        .neo-camera-name { color: white; background: alpha(black, 0.55); border-radius: 9999px; padding: 2px 8px;
                           font-size: 11px; font-weight: bold; }
        .neo-camera-placeholder { color: alpha(white, 0.5); }
        .neo-camera-badge { min-width: 20px; min-height: 20px; padding: 0; color: #5865f2; }
        .neo-camera-badge.pressed { background: alpha(#5865f2, 0.18); }
        .neo-update-bar { padding: 8px 8px 8px 14px; border-bottom: 1px solid alpha(currentColor, 0.12); }
        .neo-update-bar.info { background: alpha(#5865f2, 0.10); }
        .neo-update-bar.success { background: alpha(#3ba55d, 0.12); }
        .neo-update-bar.success image:first-child { color: #3ba55d; }
        .neo-update-bar.warning { background: alpha(#faa61a, 0.14); }
        .neo-update-bar.warning image:first-child { color: #e8960c; }
        .neo-update-bar.error { background: alpha(#ed4245, 0.12); }
        .neo-update-bar.error image:first-child { color: #ed4245; }
        """;

    private static Gtk.CssProvider? _provider;

    /// <summary>Load the app's stylesheet for the display (once).</summary>
    public static void Install()
    {
        if (_provider is not null || Gdk.Display.GetDefault() is not { } display) return;
        _provider = Gtk.CssProvider.New();
        _provider.LoadFromString(Css);
        Gtk.StyleContext.AddProviderForDisplay(display, _provider, 600); // GTK_STYLE_PROVIDER_PRIORITY_APPLICATION
    }

    /// <summary>Whether the app is drawn dark now.</summary>
    public static bool IsDark => Adw.StyleManager.GetDefault().Dark;

    /// <summary>Set a Cairo source colour from 0xRRGGBB.</summary>
    public static void Source(Cairo.Context cr, uint rgb, double alpha = 1)
    {
        var (r, g, b) = Identicon.Rgb(rgb);
        cr.SetSourceRgba(r, g, b, alpha);
    }

    /// <summary>The text colour of the theme (Cairo drawings that follow light and dark).</summary>
    public static void Foreground(Cairo.Context cr, double alpha = 1)
    {
        if (IsDark) cr.SetSourceRgba(1, 1, 1, alpha);
        else cr.SetSourceRgba(0, 0, 0, alpha * 0.8);
    }
}

/// <summary>Adwaita symbolic icon names, named for what they stand for here (the Mac's SF Symbols).</summary>
public static class Icon
{
    public const string Server = "network-server-symbolic";
    public const string Speaker = "audio-speakers-symbolic";
    public const string SpeakerOff = "audio-volume-muted-symbolic";
    public const string Mic = "audio-input-microphone-symbolic";
    public const string MicOff = "microphone-disabled-symbolic";
    public const string Headphones = "audio-headphones-symbolic";
    public const string HangUp = "call-stop-symbolic";
    public const string Listen = "audio-volume-high-symbolic";
    public const string Lock = "changes-prevent-symbolic";
    public const string Unlock = "changes-allow-symbolic";
    public const string Link = "insert-link-symbolic";
    public const string Star = "starred-symbolic";
    public const string Record = "media-record-symbolic";
    public const string Screen = "video-display-symbolic";
    public const string Settings = "emblem-system-symbolic";
    public const string People = "system-users-symbolic";
    public const string Person = "avatar-default-symbolic";
    public const string Compose = "chat-message-new-symbolic";
    public const string Hash = "user-available-symbolic";
    public const string Tree = "view-list-bullet-symbolic";
    public const string Close = "window-close-symbolic";
    public const string Info = "dialog-information-symbolic";
    public const string Warning = "dialog-warning-symbolic";
    public const string Error = "dialog-error-symbolic";
    public const string Wave = "audio-volume-medium-symbolic";
    public const string Wand = "starred-symbolic";
    public const string Hand = "input-keyboard-symbolic";
    public const string ChevronRight = "go-next-symbolic";
    public const string ChevronDown = "pan-down-symbolic";
    public const string ChevronEnd = "pan-end-symbolic";
    public const string Eye = "view-reveal-symbolic";
    public const string EyeOff = "view-conceal-symbolic";
    public const string Key = "dialog-password-symbolic";
    public const string Keyboard = "input-keyboard-symbolic";
    public const string Chat = "mail-unread-symbolic";
    public const string Palette = "preferences-desktop-appearance-symbolic";
    public const string Ticket = "bookmark-new-symbolic";
    public const string Network = "network-wired-symbolic";
    public const string Pulse = "applications-engineering-symbolic";
    public const string Shield = "security-high-symbolic";
    public const string Add = "list-add-symbolic";
    public const string Remove = "list-remove-symbolic";
    public const string Copy = "edit-copy-symbolic";
    public const string Hammer = "applications-engineering-symbolic";
    public const string Members = "sidebar-show-right-symbolic";
    public const string WaveHand = "face-smile-symbolic";
    public const string Volume1 = "audio-volume-low-symbolic";
    public const string Volume3 = "audio-volume-high-symbolic";
    public const string Paperclip = "mail-attachment-symbolic";
    public const string Check = "object-select-symbolic";
}
