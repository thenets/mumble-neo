// The OS pieces this shell hands AppServices (Neo.Shell PlatformServices),
// and the desktop services the windows use (the Windows App.xaml.cs
// App.Platform(), TrayIcon, GlobalKeys, ChatDesktop). From Neo.Platform.Linux:
//
//   - audio: PulseBackend (libpulse, so PipeWire, PulseAudio and a Flatpak's
//     pulseaudio socket), with WebRTC echo cancellation, noise suppression
//     and gain (libneo_apm.so); PulseCuePlayer for the chat cues. Test mode
//     runs on Neo.Audio's virtual device instead (EngineFactory.Backend);
//   - passwords: libsecret (the Secret portal in a Flatpak), behind
//     AppServices' FallbackSecrets; the identity key: LinuxIdentityKeySource
//     (PKCS#8 in the Secret Service, a 0600 file without one); avatars: the
//     GdkPixbuf codec. libsecret calls block, and a desktop without a login
//     keyring (the VM: auto-login, no password to unlock one) answers a write
//     to the default collection with a prompt nobody sees: every call has a
//     timeout (SecretTimeout), and once the store has failed it is not asked
//     again this launch (OnceFailedSecrets), so the app never hangs on it;
//   - cameras: LinuxCameras (GStreamer over PipeWire, the camera portal in a
//     Flatpak, V4L2 without GStreamer); test mode's is the synthetic pattern;
//   - the desktop: GNotification (GNotificationSink, ChatNotifications), the
//     Unity LauncherEntry badge, the StatusNotifierItem tray (LinuxTray) and
//     the GlobalShortcuts portal. Each starts on its own (the D-Bus ones
//     asynchronously) and, when the desktop refuses it, is logged and left
//     null: the app works without it, as on Windows.
//
// The live engine, its Restore (session restore after a reconnect), TOFU pins
// (TrustStore in the data directory) and the identity are Neo.Shell's
// EngineFactory and AppServices, as on Windows.

using Neo.Core;
using Neo.Platform.Linux.Audio;
using Neo.Platform.Linux.Desktop;
using Neo.Platform.Linux.Identity;

namespace Neo.Linux.App;

public static class LinuxPlatform
{
    /// <summary>How long one libsecret call may take before it counts as refused.</summary>
    public static readonly TimeSpan SecretTimeout = TimeSpan.FromSeconds(5);

    /// <summary>The platform for AppServices (built once, in activate).</summary>
    public static PlatformServices Services(LaunchOptions launch) => new()
    {
        AudioBackend = () => new PulseBackend(PulseOptions.FromEnvironment()),
        IdentityKeys = () => new LinuxIdentityKeySource(new OnceFailedSecrets(new LibSecretStore(kind: "identity") { Timeout = SecretTimeout })),
        Secrets = () => new OnceFailedSecrets(new LibSecretStore(kind: "password") { Timeout = SecretTimeout }),
        ImageCodec = LinuxDesktopServices.ImageCodec,
        // A NEO_DATA_DIR keeps everything of that run together (tests, a second profile).
        BlobCacheDirectory = LaunchOptions.Value("NEO_DATA_DIR") is null ? LinuxDesktopServices.BlobCacheDirectory : null,
        // GStreamer over PipeWire (the camera portal in a Flatpak), else V4L2.
        CameraDevices = Neo.Platform.Linux.Camera.LinuxCameras.Create,
    };

    /// <summary>
    /// The desktop services for this launch. Notifications and cues are there
    /// at once; the badge, the tray and the global keys arrive when their
    /// D-Bus setup is done (DesktopServices.Changed).
    /// </summary>
    public static DesktopServices Desktop(AppServices app, Adw.Application gapp, NeoApp host)
    {
        var d = new DesktopServices { Cues = Try("chat cues", () => new PulseCuePlayer()) };
        try
        {
            var notifications = new ChatNotifications(new GNotificationSink(gapp),
                c => ChatDesktop.Current?.Open(ChatDesktopLogic.Thread(c)));
            GNotificationSink.Install(gapp, notifications.Activate);
            d.Notifications = notifications;
        }
        catch (Exception e)
        {
            Log.Error("notifications unavailable", e);
        }
        d.Start(app, host);
        return d;
    }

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
/// The desktop integration a launch has (each null when the desktop refuses
/// it): the global keys, the chat cue player, the unread badge,
/// notifications, the tray. The windows read them through NeoApp.
/// </summary>
public sealed class DesktopServices : IDisposable
{
    private bool _disposed;

    public GlobalShortcutsPortal? GlobalKeys { get; private set; }
    public ICuePlayer? Cues { get; init; }
    public IBadge? Badge { get; private set; }
    public ChatNotifications? Notifications { get; set; }
    public LinuxTray? Tray { get; private set; }

    /// <summary>A service arrived (on the UI thread): the badge, the tray, the global keys.</summary>
    public event Action? Changed;

    /// <summary>Start the D-Bus services; each lands (or is logged as unavailable) on its own. Call on the UI thread.</summary>
    internal void Start(AppServices app, NeoApp host)
    {
        _ = Land("launcher badge", async () => Badge = await LauncherEntryBadge.CreateAsync());
        _ = Land("tray", async () => Tray = await LinuxTray.MakeAsync(app, host.ToggleWindow, host.ShowWindow, host.Quit));
        // InstallAsync attaches the portal to the key router, or tells it why not (the Shortcuts pane says so).
        _ = Land("global keys", async () => GlobalKeys = await GlobalShortcutsPortal.InstallAsync(app.Keys));
    }

    private async Task Land(string what, Func<Task> start)
    {
        try
        {
            await start();
        }
        catch (Exception e)
        {
            Log.Error($"{what} unavailable", e);
            return;
        }
        if (_disposed)
        {
            Dispose(force: true);
            return;
        }
        Changed?.Invoke();
    }

    public void Dispose() => Dispose(force: false);

    private void Dispose(bool force)
    {
        if (_disposed && !force) return;
        _disposed = true;
        GlobalKeys?.Dispose();
        GlobalKeys = null;
        (Cues as IDisposable)?.Dispose();
        Badge?.Dispose();
        Badge = null;
        Tray?.Dispose();
        Tray = null;
        try
        {
            Notifications?.WithdrawAll();
        }
        catch (Exception e)
        {
            Log.Error("notifications: withdraw", e);
        }
    }
}

/// <summary>
/// A secret store that is not asked again once it has failed (a timeout, no
/// Secret Service): the next call throws at once, so AppServices'
/// FallbackSecrets and the identity key's file fallback answer without
/// waiting out the timeout again.
/// </summary>
public sealed class OnceFailedSecrets(ISecretStore inner) : ISecretStore
{
    private Exception? _failed;

    public string? Secret(string account)
    {
        if (_failed is { } f) throw new DesktopServiceUnavailableException(f.Message, f);
        try
        {
            return inner.Secret(account);
        }
        catch (Exception e)
        {
            _failed = e;
            throw;
        }
    }

    public void SetSecret(string? value, string account)
    {
        if (_failed is { } f) throw new DesktopServiceUnavailableException(f.Message, f);
        try
        {
            inner.SetSecret(value, account);
        }
        catch (Exception e)
        {
            _failed = e;
            throw;
        }
    }
}
