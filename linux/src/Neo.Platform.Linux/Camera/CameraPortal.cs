// The XDG Camera portal (org.freedesktop.portal.Camera), how a sandboxed
// app (the Flatpak) reaches a camera: AccessCamera asks the user once (the
// desktop remembers the answer per app; a host app is allowed without a
// prompt), then OpenPipeWireRemote hands over a file descriptor of a
// PipeWire connection that sees the cameras only. GstCameras gives that fd
// to pipewiresrc (and to the PipeWire device provider to list the cameras).
//
// On its own D-Bus connection; requests are answered through a Request
// object's Response signal, as in GlobalShortcutsPortal.

using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;
using Neo.Core;
using Neo.Platform.Linux.Desktop;
using Neo.Platform.Linux.Desktop.DBus;
using Neo.Shell;
using Tmds.DBus.Protocol;

namespace Neo.Platform.Linux.Camera;

[SupportedOSPlatform("linux")]
public sealed class CameraPortal : IDisposable
{
    public const string Interface = "org.freedesktop.portal.Camera";
    private const string PortalName = GlobalShortcutsPortal.PortalName;
    private const string PortalPath = GlobalShortcutsPortal.PortalPath;

    private static int s_tokens;
    private readonly DBusConnection _connection;

    private CameraPortal(DBusConnection connection) => _connection = connection;

    /// <summary>Connect to the session bus and check the portal has the Camera interface; CameraException saying why not.</summary>
    public static async Task<CameraPortal> ConnectAsync(string? busAddress = null)
    {
        DBusConnection c;
        try
        {
            c = await Bus.ConnectSessionAsync(busAddress).ConfigureAwait(false);
        }
        catch (DesktopServiceUnavailableException e)
        {
            throw new CameraException($"The camera portal is not reachable: {e.Message}.", e);
        }
        var p = new CameraPortal(c);
        try
        {
            p.Version = (await Bus.GetPropertyAsync(c, PortalName, PortalPath, Interface, "version").ConfigureAwait(false)) is { Type: VariantValueType.UInt32 } v
                ? v.GetUInt32()
                : 1;
            return p;
        }
        catch (DBusErrorReplyException e)
        {
            p.Dispose();
            throw new CameraException(e.ErrorName == "org.freedesktop.DBus.Error.ServiceUnknown"
                ? "There is no desktop portal (xdg-desktop-portal), which a sandboxed app needs for the camera."
                : "The desktop portal has no camera support.", e);
        }
    }

    public uint Version { get; private set; }

    /// <summary>The portal's IsCameraPresent (false when it cannot tell).</summary>
    public async Task<bool> IsCameraPresentAsync()
    {
        try
        {
            var v = await Bus.GetPropertyAsync(_connection, PortalName, PortalPath, Interface, "IsCameraPresent").ConfigureAwait(false);
            return v.Type == VariantValueType.Bool && v.GetBool();
        }
        catch (DBusErrorReplyException)
        {
            return false;
        }
    }

    /// <summary>AccessCamera: the user allows the camera (or did before). CameraException when refused or unanswered within timeout.</summary>
    public async Task AccessAsync(TimeSpan timeout)
    {
        var n = Interlocked.Increment(ref s_tokens);
        var token = $"neo_camera_{Environment.ProcessId}_{n}";
        var sender = (_connection.UniqueName ?? "").TrimStart(':').Replace('.', '_');
        var path = $"{PortalPath}/request/{sender}/{token}";
        var done = new TaskCompletionSource<uint>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var watch = await _connection.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = GlobalShortcutsPortal.RequestInterface, Member = "Response", Path = path },
            static (m, _) => m.GetBodyReader().ReadUInt32(),
            note =>
            {
                if (note.HasValue) done.TrySetResult(note.Value);
                else if (note.IsCompletion) done.TrySetException(note.CompletionReason ?? new DBusConnectionClosedException("the D-Bus connection closed"));
            }, false, ObserverFlags.None, null).ConfigureAwait(false);
        MessageBuffer call;
        using (var w = _connection.GetMessageWriter())
        {
            w.WriteMethodCallHeader(PortalName, PortalPath, Interface, "AccessCamera", "a{sv}", MessageFlags.None);
            w.WriteDictionary(new Dictionary<string, VariantValue> { ["handle_token"] = VariantValue.String(token) });
            call = w.CreateMessage();
        }
        string handle;
        try
        {
            handle = await _connection.CallMethodAsync(call, static (m, _) => m.GetBodyReader().ReadObjectPathAsString(), null).ConfigureAwait(false);
        }
        catch (DBusErrorReplyException e)
        {
            throw new CameraException(CameraLogic.UserMessage(e.ErrorMessage ?? e.ErrorName), e);
        }
        if (handle != path) Log.Info($"camera: the portal's request {handle} is not the predicted {path}");
        var winner = await Task.WhenAny(done.Task, Task.Delay(timeout)).ConfigureAwait(false);
        if (winner != done.Task)
        {
            // Take the dialog down: left open, it would sit over the desktop with nobody waiting for it.
            await CloseRequestAsync(handle).ConfigureAwait(false);
            throw new CameraException("The camera permission was not answered.");
        }
        var code = await done.Task.ConfigureAwait(false);
        switch (code)
        {
            case 0:
                return;
            case 1:
                throw new CameraException("Camera access was denied. Allow it in your system's privacy settings.");
            default:
                throw new CameraException("The desktop refused camera access.");
        }
    }

    private async Task CloseRequestAsync(string handle)
    {
        try
        {
            MessageBuffer call;
            using (var w = _connection.GetMessageWriter())
            {
                w.WriteMethodCallHeader(PortalName, handle, GlobalShortcutsPortal.RequestInterface, "Close", null, MessageFlags.None);
                call = w.CreateMessage();
            }
            await _connection.CallMethodAsync(call).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            Log.Info($"camera: closing the portal request {handle}: {e.Message}");
        }
    }

    /// <summary>OpenPipeWireRemote: a PipeWire connection's fd that sees the cameras (after AccessAsync).</summary>
    public async Task<SafeFileHandle> OpenPipeWireRemoteAsync()
    {
        MessageBuffer call;
        using (var w = _connection.GetMessageWriter())
        {
            w.WriteMethodCallHeader(PortalName, PortalPath, Interface, "OpenPipeWireRemote", "a{sv}", MessageFlags.None);
            w.WriteDictionary(new Dictionary<string, VariantValue>());
            call = w.CreateMessage();
        }
        try
        {
            return await _connection.CallMethodAsync(call, static (m, _) => m.GetBodyReader().ReadHandle<SafeFileHandle>(), null).ConfigureAwait(false);
        }
        catch (DBusErrorReplyException e)
        {
            throw new CameraException(CameraLogic.UserMessage(e.ErrorMessage ?? e.ErrorName), e);
        }
    }

    public void Dispose() => _connection.Dispose();
}
