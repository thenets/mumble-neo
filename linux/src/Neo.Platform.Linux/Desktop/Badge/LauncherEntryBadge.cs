// The unread count on the app's launcher icon: Unity's LauncherEntry API,
// which Ubuntu's dock (Dash to Dock), KDE Plasma's task manager, Dash to
// Panel and Plank read. The app broadcasts
//   com.canonical.Unity.LauncherEntry.Update(s app_uri, a{sv} properties)
// with "count" (x) and "count-visible" (b), app_uri being
// "application://<desktop id>", and answers Query() with the same (docks that
// start later ask). Stock GNOME shows no badge; nothing fails there, the
// signal simply has no listener. The Windows counterpart is TaskbarBadge.
//
// SetCount is IBadge's: 0 hides the badge; it returns 0 when the signal was
// sent and -1 when it could not be (no session bus, the connection gone),
// which is the "negative when the OS refused it" of the interface. Create()
// throws DesktopServiceUnavailableException when there is no session bus.

using System.Runtime.Versioning;
using Neo.Platform.Linux.Desktop.DBus;
using Neo.Shell;
using Tmds.DBus.Protocol;

namespace Neo.Platform.Linux.Desktop;

[SupportedOSPlatform("linux")]
public sealed class LauncherEntryBadge : IBadge
{
    public const string Interface = "com.canonical.Unity.LauncherEntry";
    public const string DefaultDesktopId = "org.thenets.MumbleNeo.desktop";

    private readonly DBusConnection _connection;
    private readonly bool _ownsConnection;
    private readonly object _lock = new();
    private bool _disposed;

    private LauncherEntryBadge(DBusConnection connection, bool owns, string desktopId)
    {
        _connection = connection;
        _ownsConnection = owns;
        AppUri = "application://" + desktopId;
        ObjectPath = PathFor(desktopId);
    }

    /// <summary>"application://org.thenets.MumbleNeo.desktop".</summary>
    public string AppUri { get; }

    /// <summary>The object the signal comes from (and Query is answered on).</summary>
    public string ObjectPath { get; }

    public int Count { get; private set; }

    /// <summary>The badge connection's unique bus name (where Query is answered).</summary>
    public string? UniqueName => _connection.UniqueName;

    /// <summary>The badge on the session bus (its own connection unless one is given).</summary>
    public static async Task<LauncherEntryBadge> CreateAsync(string desktopId = DefaultDesktopId, DBusConnection? connection = null)
    {
        var owns = connection is null;
        var c = connection ?? await Bus.ConnectSessionAsync().ConfigureAwait(false);
        var badge = new LauncherEntryBadge(c, owns, desktopId);
        c.AddMethodHandler(new QueryHandler(badge));
        return badge;
    }

    /// <summary>/com/canonical/unity/launcherentry/&lt;djb2 hash of the desktop id&gt;, as libunity names it.</summary>
    public static string PathFor(string desktopId)
    {
        uint h = 5381;
        foreach (var b in System.Text.Encoding.UTF8.GetBytes(desktopId)) h = unchecked(h * 33 + b);
        return "/com/canonical/unity/launcherentry/" + h.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    public int SetCount(int count)
    {
        int c;
        lock (_lock)
        {
            if (_disposed) return -1;
            Count = Math.Max(0, count);
            c = Count;
        }
        try
        {
            return Bus.EmitSignal(_connection, ObjectPath, Interface, "Update", "sa{sv}", (ref MessageWriter w) =>
            {
                w.WriteString(AppUri);
                Bus.WriteProperties(ref w, Properties(c));
            }) ? 0 : -1;
        }
        catch (Exception e)
        {
            Log.Error("badge: LauncherEntry.Update", e);
            return -1;
        }
    }

    /// <summary>The properties a count sends.</summary>
    public static Dictionary<string, DBusValue> Properties(int count) => new()
    {
        ["count"] = DBusValue.Int64(count),
        ["count-visible"] = DBusValue.Bool(count > 0),
    };

    public void Dispose()
    {
        lock (_lock)
        {
            if (_disposed) return;
            _disposed = true;
        }
        try
        {
            // Docks keep the last count: clear it on the way out.
            Bus.EmitSignal(_connection, ObjectPath, Interface, "Update", "sa{sv}", (ref MessageWriter w) =>
            {
                w.WriteString(AppUri);
                Bus.WriteProperties(ref w, Properties(0));
            });
            _connection.RemoveMethodHandler(ObjectPath);
        }
        catch (Exception)
        {
            // The connection is already gone.
        }
        if (_ownsConnection) _connection.Dispose();
    }

    private const string Xml = """
        <node><interface name="com.canonical.Unity.LauncherEntry">
          <method name="Query"><arg type="s" name="app_uri" direction="out"/><arg type="a{sv}" name="properties" direction="out"/></method>
          <signal name="Update"><arg type="s" name="app_uri"/><arg type="a{sv}" name="properties"/></signal>
        </interface></node>
        """;

    private sealed class QueryHandler(LauncherEntryBadge badge) : IPathMethodHandler
    {
        public string Path => badge.ObjectPath;
        public bool HandlesChildPaths => false;

        public ValueTask HandleMethodAsync(MethodContext ctx)
        {
            if (ctx.IsDBusIntrospectRequest)
            {
                Bus.ReplyIntrospect(ctx, Xml);
            }
            else if (ctx.Request.MemberAsString == "Query")
            {
                var count = badge.Count;
                Bus.Reply(ctx, "sa{sv}", (ref MessageWriter w) =>
                {
                    w.WriteString(badge.AppUri);
                    Bus.WriteProperties(ref w, Properties(count));
                });
            }
            else
            {
                ctx.ReplyUnknownMethodError();
            }
            return default;
        }
    }
}
