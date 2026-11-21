// Real key events on GNOME without hardware: Mutter's RemoteDesktop API
// (org.gnome.Mutter.RemoteDesktop, the virtual keyboard gnome-remote-desktop
// uses). A key sent this way goes through the compositor like a key on a
// keyboard: a GlobalShortcuts grab sees it (the portal's Activated and
// Deactivated), otherwise the focused window does. The Linux counterpart of
// the Windows test mode's SendInput; Wayland lets no client inject input
// into another, and only the session's own clients may call Mutter's API.
//
// A session holds its keys: a key pressed stays down until released, or
// until the session stops (Mutter lets go of what it held). Test seam for
// the VM suite and the VM tests; not used by the app outside test mode.
//
// The shell fires global shortcut grabs in its normal mode only: with the
// Activities overview open (as at login) a bound key does nothing. Each
// press closes it first (org.gnome.Shell's OverviewActive, settable over
// D-Bus).

using System.Runtime.Versioning;
using Neo.Platform.Linux.Desktop.DBus;
using Tmds.DBus.Protocol;

namespace Neo.Platform.Linux.Desktop;

[SupportedOSPlatform("linux")]
public sealed class RemoteDesktopKeyboard : IDisposable
{
    public const string Service = "org.gnome.Mutter.RemoteDesktop";
    public const string ObjectPath = "/org/gnome/Mutter/RemoteDesktop";
    public const string SessionInterface = Service + ".Session";

    private readonly DBusConnection _connection;
    private readonly string _session;
    private readonly HashSet<uint> _held = [];
    private bool _disposed;

    private RemoteDesktopKeyboard(DBusConnection connection, string session)
    {
        _connection = connection;
        _session = session;
    }

    /// <summary>A started RemoteDesktop session; throws DesktopServiceUnavailableException when Mutter's API is not there.</summary>
    public static async Task<RemoteDesktopKeyboard> StartAsync(string? busAddress = null)
    {
        var c = await Bus.ConnectSessionAsync(busAddress).ConfigureAwait(false);
        try
        {
            var session = await c.CallMethodAsync(Message(c, ObjectPath, Service, "CreateSession", null, null),
                static (m, _) => m.GetBodyReader().ReadObjectPathAsString(), null).ConfigureAwait(false);
            await c.CallMethodAsync(Message(c, session, SessionInterface, "Start", null, null)).ConfigureAwait(false);
            return new RemoteDesktopKeyboard(c, session);
        }
        catch (Exception e)
        {
            c.Dispose();
            throw new DesktopServiceUnavailableException($"Mutter's RemoteDesktop API is not available ({e.Message})", e);
        }
    }

    /// <summary>The keys this session holds down (evdev codes).</summary>
    public IReadOnlyCollection<uint> Held => _held;

    /// <summary>A key down or up by its evdev code (KEY_F13 = 183), as a physical key would send it.</summary>
    public async Task KeyAsync(uint evdev, bool down)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (down) await CloseOverviewAsync(_connection).ConfigureAwait(false);
        await _connection.CallMethodAsync(Message(_connection, _session, SessionInterface, "NotifyKeyboardKeycode", "ub", (ref MessageWriter w) =>
        {
            w.WriteUInt32(evdev);
            w.WriteBool(down);
        })).ConfigureAwait(false);
        if (down) _held.Add(evdev);
        else _held.Remove(evdev);
    }

    /// <summary>A key down or up by its X keysym (XK_F9 = 0xFFC6), through the compositor's current keymap.</summary>
    public async Task KeysymAsync(uint keysym, bool down)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (down) await CloseOverviewAsync(_connection).ConfigureAwait(false);
        await _connection.CallMethodAsync(Message(_connection, _session, SessionInterface, "NotifyKeyboardKeysym", "ub", (ref MessageWriter w) =>
        {
            w.WriteUInt32(keysym);
            w.WriteBool(down);
        })).ConfigureAwait(false);
    }

    /// <summary>Close the Activities overview (global shortcut grabs fire only outside it). Best effort.</summary>
    public static async Task CloseOverviewAsync(DBusConnection c)
    {
        try
        {
            await c.CallMethodAsync(Message(c, "/org/gnome/Shell", Bus.PropertiesInterface, "Set", "ssv", (ref MessageWriter w) =>
            {
                w.WriteString("org.gnome.Shell");
                w.WriteString("OverviewActive");
                w.WriteVariantBool(false);
            }, "org.gnome.Shell")).ConfigureAwait(false);
        }
        catch (Exception e) when (e is DBusErrorReplyException or DBusConnectionException)
        {
        }
    }

    private static MessageBuffer Message(DBusConnection c, string path, string iface, string member, string? sig, BodyWriter? body,
        string destination = Service)
    {
        var w = c.GetMessageWriter();
        try
        {
            w.WriteMethodCallHeader(destination, path, iface, member, sig, MessageFlags.None);
            body?.Invoke(ref w);
            return w.CreateMessage();
        }
        finally
        {
            w.Dispose();
        }
    }

    /// <summary>Stop the session: Mutter lets go of any key it still holds.</summary>
    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        var c = _connection;
        var session = _session;
        // Off the caller's thread: the reply must arrive before the connection closes.
        _ = Task.Run(async () =>
        {
            try
            {
                await c.CallMethodAsync(Message(c, session, SessionInterface, "Stop", null, null)).WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (Exception)
            {
            }
            c.Dispose();
        });
    }
}
