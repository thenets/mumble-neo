// The OS pieces this shell hands AppServices (Neo.Shell PlatformServices),
// and the desktop services the windows use. Phase 1 runs on FakeEngine with
// none of them: the virtual audio device, keys and passwords in memory, no
// image codec (GTK decodes avatars itself: AvatarView). Phase 2 drops the
// real ones in here, from Neo.Platform.Linux: the Pulse backend, the
// libsecret store and identity key, the GdkPixbuf codec; and the
// GlobalShortcuts key source, tray, badge and notifications (Desktop).

namespace Neo.Linux.App;

public static class LinuxPlatform
{
    /// <summary>The platform for AppServices (built once, in activate).</summary>
    public static PlatformServices Services() => PlatformServices.None;

    /// <summary>The desktop services for this launch (none yet: each window works without them).</summary>
    public static DesktopServices Desktop(AppServices app) => new();
}

/// <summary>
/// The desktop integration a launch may have (each null when the desktop
/// refuses it or it is not built yet): global keys, the chat cue player, the
/// unread badge. The windows read them through NeoApp.
/// </summary>
public sealed class DesktopServices : IDisposable
{
    public Neo.Shell.IGlobalKeySource? GlobalKeys { get; init; }
    public string? GlobalKeysFailure { get; init; } = "Global shortcuts come with the desktop integration (not in this build yet).";
    public ICuePlayer? Cues { get; init; }
    public IBadge? Badge { get; init; }

    public void Dispose()
    {
        (GlobalKeys as IDisposable)?.Dispose();
        Badge?.Dispose();
    }
}
