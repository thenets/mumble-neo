// The OS pieces this shell hands AppServices (Neo.Shell PlatformServices),
// and the desktop services the windows use (the Windows App.xaml.cs
// App.Platform()). From Neo.Platform.Linux:
//
//   - audio: PulseBackend (libpulse, so PipeWire, PulseAudio and a Flatpak's
//     pulseaudio socket), with WebRTC echo cancellation, noise suppression
//     and gain (libneo_apm.so) when the voice processing settings ask;
//     PulseCuePlayer for the chat cues. Test mode runs on Neo.Audio's
//     virtual device instead (EngineFactory.Backend);
//   - the identity key and remembered passwords: a 0600 key file in the data
//     directory and passwords for this launch only, until the libsecret
//     store lands (Desktop/: ISecretStore, IIdentityKeySource);
//   - avatars: shown by GTK itself (AvatarView), the editor needs the
//     GdkPixbuf IImageCodec (Desktop/), none yet;
//   - the desktop: global shortcuts (portal), the tray, the launcher badge and
//     notifications come with Desktop/; until then each is null and the app
//     says so where it matters (Settings' Shortcuts pane, test mode).
//
// The live engine, its Restore (session restore after a reconnect), TOFU pins
// (TrustStore in the data directory) and the identity are Neo.Shell's
// EngineFactory and AppServices, as on Windows.

using Neo.Core;
using Neo.Platform.Linux.Audio;

namespace Neo.Linux.App;

public static class LinuxPlatform
{
    /// <summary>The platform for AppServices (built once, in activate).</summary>
    public static PlatformServices Services(LaunchOptions launch) => new()
    {
        AudioBackend = () => new PulseBackend(PulseOptions.FromEnvironment()),
        IdentityKeys = () => new StorageKeySource(new FileKeyStorage(Path.Combine(launch.DataDirectory, "identity.key"))),
        Secrets = () => new MemorySecrets(),
        ImageCodec = null,
    };

    /// <summary>The desktop services for this launch (each null when the desktop refuses it or it is not built yet).</summary>
    public static DesktopServices Desktop(AppServices app) => new()
    {
        Cues = Try("chat cues", () => new PulseCuePlayer()),
    };

    private static T? Try<T>(string what, Func<T> make) where T : class
    {
        try
        {
            return make();
        }
        catch (Exception e)
        {
            Log.Error($"{what} unavailable", e);
            return null;
        }
    }
}

/// <summary>
/// The desktop integration a launch may have (each null when the desktop
/// refuses it or it is not built yet): global keys, the chat cue player, the
/// unread badge, notifications. The windows read them through NeoApp.
/// </summary>
public sealed class DesktopServices : IDisposable
{
    public Neo.Shell.IGlobalKeySource? GlobalKeys { get; init; }
    public string? GlobalKeysFailure { get; init; } = "Global shortcuts come with the desktop integration (not in this build yet).";
    public ICuePlayer? Cues { get; init; }
    public IBadge? Badge { get; init; }

    /// <summary>Posts a desktop notification (title, body, the conversation a click opens); false when the desktop refused it.</summary>
    public Func<string, string, string, bool>? Notify { get; init; }

    public void Dispose()
    {
        (GlobalKeys as IDisposable)?.Dispose();
        (Cues as IDisposable)?.Dispose();
        Badge?.Dispose();
    }
}
