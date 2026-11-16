// The tray icon on Linux: a StatusNotifierItem (KDE's spec, which KDE
// Plasma, Ubuntu's dock, XFCE, Cinnamon and GNOME's AppIndicator extension
// host) with its menu over com.canonical.dbusmenu, both exported on the
// session bus with Tmds.DBus.Protocol. The Windows counterpart is TrayIcon
// (Shell_NotifyIcon), the Mac's NSStatusItem.
//
//   - The item lives at /StatusNotifierItem under the well-known name
//     org.kde.StatusNotifierItem-<pid>-<n> and is registered with
//     org.kde.StatusNotifierWatcher; when the watcher goes and comes back (the
//     extension reloaded, the shell restarted), it registers again.
//   - Icon: IconPixmap (ARGB32 pixmaps, one per size) and/or IconName (a
//     themed icon); the tooltip is ToolTip's title and body; Title is the
//     app's name. Category Communications, Status Active.
//   - Menu: /MenuBar, com.canonical.dbusmenu v3 from TrayModel's items
//     (DbusMenuModel). A pick raises MenuClicked with its TrayAction; the
//     menu about to open raises MenuOpening, so the app can refresh it.
//   - Activate (a left click) raises Activated; SecondaryActivate (middle
//     click) SecondaryActivated.
//
// Unavailable: StartAsync throws DesktopServiceUnavailableException when
// there is no session bus or no StatusNotifierWatcher on it (stock GNOME
// without the AppIndicator extension), as Windows reports what it cannot
// install; the app then runs without a tray icon (and should not hide its
// window to a tray that is not there).
//
// Events are raised on the SynchronizationContext given (the UI thread), or
// on the D-Bus reader thread.

using System.Runtime.Versioning;
using Neo.Platform.Linux.Desktop.DBus;
using Neo.Shell;
using Tmds.DBus.Protocol;

namespace Neo.Platform.Linux.Desktop;

[SupportedOSPlatform("linux")]
public sealed class StatusNotifierTray : IDisposable
{
    public const string WatcherName = "org.kde.StatusNotifierWatcher";
    public const string WatcherPath = "/StatusNotifierWatcher";
    public const string ItemInterface = "org.kde.StatusNotifierItem";
    public const string ItemPath = "/StatusNotifierItem";
    public const string MenuInterface = "com.canonical.dbusmenu";
    public const string MenuPath = "/MenuBar";

    private static int s_count;

    private readonly DBusConnection _connection;
    private readonly bool _ownsConnection;
    private readonly SynchronizationContext? _context;
    private readonly object _lock = new();
    private IDisposable? _ownerWatch;
    private bool _disposed;

    // State, under _lock.
    private string _title;
    private string _iconName = "";
    private TrayPixmap[] _pixmaps = [];
    private string _tipTitle = "";
    private string _tipBody = "";
    private DbusMenuNode _menu = DbusMenuModel.Build([]);
    private uint _revision = 1;

    private StatusNotifierTray(DBusConnection connection, bool owns, string id, string title, SynchronizationContext? context)
    {
        _connection = connection;
        _ownsConnection = owns;
        _context = context;
        Id = id;
        _title = title;
        BusName = $"org.kde.StatusNotifierItem-{Environment.ProcessId}-{Interlocked.Increment(ref s_count)}";
    }

    /// <summary>The item's Id property (stable per app; hosts remember positions by it).</summary>
    public string Id { get; }

    /// <summary>The well-known name the item is exported under.</summary>
    public string BusName { get; }

    /// <summary>Registered with the current StatusNotifierWatcher.</summary>
    public bool Registered { get; private set; }

    /// <summary>A left click on the icon.</summary>
    public event Action? Activated;

    /// <summary>A middle click on the icon.</summary>
    public event Action? SecondaryActivated;

    /// <summary>A menu item was picked.</summary>
    public event Action<TrayAction>? MenuClicked;

    /// <summary>The host is about to show the menu: a chance to SetMenu with the current state.</summary>
    public event Action? MenuOpening;

    /// <summary>Registration changed (the watcher went away or came back): the argument is Registered.</summary>
    public event Action<bool>? RegistrationChanged;

    /// <summary>
    /// Export the item and its menu and register it with the watcher. Throws
    /// DesktopServiceUnavailableException when there is no session bus or no
    /// StatusNotifierWatcher.
    /// </summary>
    public static async Task<StatusNotifierTray> StartAsync(string id = "mumble-neo", string title = "Mumble Neo",
        SynchronizationContext? context = null, DBusConnection? connection = null)
    {
        var owns = connection is null;
        var c = connection ?? await Bus.ConnectSessionAsync().ConfigureAwait(false);
        StatusNotifierTray? tray = null;
        try
        {
            if (!await Bus.NameHasOwnerAsync(c, WatcherName).ConfigureAwait(false))
                throw new DesktopServiceUnavailableException(
                    "there is no StatusNotifierWatcher on the session bus, so the desktop shows no tray icons (on GNOME, the AppIndicator extension provides one)");
            tray = new StatusNotifierTray(c, owns, id, title, context);
            c.AddMethodHandlers([new ItemHandler(tray), new MenuHandler(tray)]);
            if (!await c.TryRequestNameAsync(tray.BusName, RequestNameOptions.None).ConfigureAwait(false))
                throw new DesktopServiceUnavailableException($"the name {tray.BusName} is taken on the session bus");
            tray._ownerWatch = await c.AddMatchAsync(
                new MatchRule
                {
                    Type = MessageType.Signal,
                    Sender = Bus.DaemonName,
                    Interface = Bus.DaemonName,
                    Member = "NameOwnerChanged",
                    Arg0 = WatcherName,
                },
                static (m, _) =>
                {
                    var r = m.GetBodyReader();
                    r.ReadString();
                    r.ReadString();
                    return r.ReadString();
                },
                n =>
                {
                    if (n.HasValue) tray.OnWatcherOwner(n.Value);
                }, false, ObserverFlags.None, null).ConfigureAwait(false);
            await tray.RegisterAsync().ConfigureAwait(false);
            return tray;
        }
        catch (Exception e)
        {
            tray?.Dispose();
            if (owns && tray is null) c.Dispose();
            if (e is DesktopServiceUnavailableException) throw;
            throw new DesktopServiceUnavailableException($"the tray icon could not be registered ({e.Message})", e);
        }
    }

    private async Task RegisterAsync()
    {
        await _connection.CallMethodAsync(RegisterMessage()).ConfigureAwait(false);
        SetRegistered(true);
    }

    private MessageBuffer RegisterMessage()
    {
        using var w = _connection.GetMessageWriter();
        w.WriteMethodCallHeader(WatcherName, WatcherPath, WatcherName, "RegisterStatusNotifierItem", "s", MessageFlags.None);
        w.WriteString(BusName);
        return w.CreateMessage();
    }

    private void OnWatcherOwner(string newOwner)
    {
        if (_disposed) return;
        if (newOwner.Length == 0)
        {
            SetRegistered(false);
            return;
        }
        // A new watcher: register again (it does not know us).
        _ = Task.Run(async () =>
        {
            try
            {
                await RegisterAsync().ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Log.Error("tray: registering with the new StatusNotifierWatcher", ex);
            }
        });
    }

    private void SetRegistered(bool value)
    {
        if (Registered == value) return;
        Registered = value;
        Raise(() => RegistrationChanged?.Invoke(value));
    }

    /// <summary>The icon: pixmaps (several sizes; the host picks) and/or a themed icon name.</summary>
    public void SetIcon(IReadOnlyList<TrayPixmap> pixmaps, string? iconName = null)
    {
        lock (_lock)
        {
            _pixmaps = [.. pixmaps];
            _iconName = iconName ?? "";
        }
        Emit("NewIcon");
    }

    /// <summary>The tooltip (title, then an optional body).</summary>
    public void SetToolTip(string title, string? body = null)
    {
        lock (_lock)
        {
            _tipTitle = title;
            _tipBody = body ?? "";
        }
        Emit("NewToolTip");
    }

    public void SetTitle(string title)
    {
        lock (_lock) _title = title;
        Emit("NewTitle");
    }

    /// <summary>The menu (TrayModel.Menu): only changed items are sent when the shape is the same, else a new layout.</summary>
    public void SetMenu(IReadOnlyList<TrayItem> items)
    {
        var next = DbusMenuModel.Build(items);
        List<DbusMenuNode>? changed;
        uint revision;
        lock (_lock)
        {
            changed = DbusMenuModel.ChangedProperties(_menu, next);
            _menu = next;
            if (changed is null) _revision++;
            revision = _revision;
        }
        if (changed is null)
        {
            Bus.EmitSignal(_connection, MenuPath, MenuInterface, "LayoutUpdated", "ui", (ref MessageWriter w) =>
            {
                w.WriteUInt32(revision);
                w.WriteInt32(DbusMenuModel.RootId);
            });
        }
        else if (changed.Count > 0)
        {
            Bus.EmitSignal(_connection, MenuPath, MenuInterface, "ItemsPropertiesUpdated", "a(ia{sv})a(ias)", (ref MessageWriter w) =>
            {
                var a = w.WriteArrayStart(DBusType.Struct);
                foreach (var n in changed)
                {
                    w.WriteStructureStart();
                    w.WriteInt32(n.Id);
                    WriteMenuProperties(ref w, n.Properties);
                }
                w.WriteArrayEnd(a);
                var removed = w.WriteArrayStart(DBusType.Struct);
                w.WriteArrayEnd(removed);
            });
        }
    }

    /// <summary>The menu as served now (tests, diagnostics).</summary>
    public DbusMenuNode Menu
    {
        get
        {
            lock (_lock) return _menu;
        }
    }

    private void Emit(string signal)
    {
        if (!_disposed) Bus.EmitSignal(_connection, ItemPath, ItemInterface, signal, null, null);
    }

    private void Raise(Action a)
    {
        if (_context is { } c) c.Post(_ => a(), null);
        else a();
    }

    private Dictionary<string, DBusValue> ItemProperties()
    {
        lock (_lock)
        {
            var pixmaps = _pixmaps;
            var tip = (_tipTitle, _tipBody);
            return new Dictionary<string, DBusValue>
            {
                ["Category"] = DBusValue.String("Communications"),
                ["Id"] = DBusValue.String(Id),
                ["Title"] = DBusValue.String(_title),
                ["Status"] = DBusValue.String("Active"),
                ["WindowId"] = DBusValue.Int32(0),
                ["IconName"] = DBusValue.String(_iconName),
                ["IconThemePath"] = DBusValue.String(""),
                ["IconPixmap"] = Pixmaps(pixmaps),
                ["OverlayIconName"] = DBusValue.String(""),
                ["OverlayIconPixmap"] = Pixmaps([]),
                ["AttentionIconName"] = DBusValue.String(""),
                ["AttentionIconPixmap"] = Pixmaps([]),
                ["AttentionMovieName"] = DBusValue.String(""),
                ["ToolTip"] = new DBusValue("(sa(iiay)ss)", (ref MessageWriter w) =>
                {
                    w.WriteStructureStart();
                    w.WriteString(""); // icon name
                    WritePixmaps(ref w, []);
                    w.WriteString(tip._tipTitle);
                    w.WriteString(tip._tipBody);
                }),
                ["ItemIsMenu"] = DBusValue.Bool(false),
                ["Menu"] = DBusValue.Path(MenuPath),
            };
        }
    }

    private static DBusValue Pixmaps(TrayPixmap[] pixmaps) => new("a(iiay)", (ref MessageWriter w) => WritePixmaps(ref w, pixmaps));

    private static void WritePixmaps(ref MessageWriter w, TrayPixmap[] pixmaps)
    {
        var a = w.WriteArrayStart(DBusType.Struct);
        foreach (var p in pixmaps)
        {
            w.WriteStructureStart();
            w.WriteInt32(p.Width);
            w.WriteInt32(p.Height);
            w.WriteArray(p.Argb);
        }
        w.WriteArrayEnd(a);
    }

    private static Dictionary<string, DBusValue> MenuObjectProperties() => new()
    {
        ["Version"] = DBusValue.UInt32(3),
        ["TextDirection"] = DBusValue.String("ltr"),
        ["Status"] = DBusValue.String("normal"),
        ["IconThemePath"] = DBusValue.Strings([]),
    };

    internal static DBusValue MenuValue(object v) => v switch
    {
        string s => DBusValue.String(s),
        bool b => DBusValue.Bool(b),
        int i => DBusValue.Int32(i),
        _ => DBusValue.String(v.ToString() ?? ""),
    };

    private static void WriteMenuProperties(ref MessageWriter w, IReadOnlyDictionary<string, object> props) =>
        Bus.WriteProperties(ref w, props.Select(p => new KeyValuePair<string, DBusValue>(p.Key, MenuValue(p.Value))));

    private static void WriteNode(ref MessageWriter w, DbusMenuNode node, int depth, IReadOnlyCollection<string> names)
    {
        w.WriteStructureStart();
        w.WriteInt32(node.Id);
        WriteMenuProperties(ref w, DbusMenuModel.Filter(node.Properties, names));
        var a = w.WriteArrayStart(DBusType.Variant);
        if (depth != 0)
        {
            foreach (var c in node.Children)
            {
                w.WriteSignature("(ia{sv}av)");
                WriteNode(ref w, c, depth < 0 ? -1 : depth - 1, names);
            }
        }
        w.WriteArrayEnd(a);
    }

    private void OnMenuEvent(int id, string eventId)
    {
        if (eventId != "clicked") return;
        DbusMenuNode? node;
        lock (_lock) node = _menu.Find(id);
        if (node is { Action: not TrayAction.None } n) Raise(() => MenuClicked?.Invoke(n.Action));
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _ownerWatch?.Dispose();
        try
        {
            _connection.RemoveMethodHandlers([ItemPath, MenuPath]);
            _ = _connection.ReleaseNameAsync(BusName);
        }
        catch (Exception)
        {
            // The connection is already gone.
        }
        if (_ownsConnection) _connection.Dispose();
        Registered = false;
    }

    private const string ItemXml = """
        <node><interface name="org.kde.StatusNotifierItem">
          <property name="Category" type="s" access="read"/><property name="Id" type="s" access="read"/>
          <property name="Title" type="s" access="read"/><property name="Status" type="s" access="read"/>
          <property name="WindowId" type="i" access="read"/><property name="IconName" type="s" access="read"/>
          <property name="IconThemePath" type="s" access="read"/><property name="IconPixmap" type="a(iiay)" access="read"/>
          <property name="OverlayIconName" type="s" access="read"/><property name="OverlayIconPixmap" type="a(iiay)" access="read"/>
          <property name="AttentionIconName" type="s" access="read"/><property name="AttentionIconPixmap" type="a(iiay)" access="read"/>
          <property name="AttentionMovieName" type="s" access="read"/><property name="ToolTip" type="(sa(iiay)ss)" access="read"/>
          <property name="ItemIsMenu" type="b" access="read"/><property name="Menu" type="o" access="read"/>
          <method name="ContextMenu"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
          <method name="Activate"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
          <method name="SecondaryActivate"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
          <method name="Scroll"><arg name="delta" type="i" direction="in"/><arg name="orientation" type="s" direction="in"/></method>
          <signal name="NewTitle"/><signal name="NewIcon"/><signal name="NewAttentionIcon"/><signal name="NewOverlayIcon"/>
          <signal name="NewToolTip"/><signal name="NewStatus"><arg name="status" type="s"/></signal>
        </interface></node>
        """;

    private const string MenuXml = """
        <node><interface name="com.canonical.dbusmenu">
          <property name="Version" type="u" access="read"/><property name="TextDirection" type="s" access="read"/>
          <property name="Status" type="s" access="read"/><property name="IconThemePath" type="as" access="read"/>
          <method name="GetLayout"><arg type="i" name="parentId" direction="in"/><arg type="i" name="recursionDepth" direction="in"/>
            <arg type="as" name="propertyNames" direction="in"/><arg type="u" name="revision" direction="out"/>
            <arg type="(ia{sv}av)" name="layout" direction="out"/></method>
          <method name="GetGroupProperties"><arg type="ai" name="ids" direction="in"/><arg type="as" name="propertyNames" direction="in"/>
            <arg type="a(ia{sv})" name="properties" direction="out"/></method>
          <method name="GetProperty"><arg type="i" name="id" direction="in"/><arg type="s" name="name" direction="in"/>
            <arg type="v" name="value" direction="out"/></method>
          <method name="Event"><arg type="i" name="id" direction="in"/><arg type="s" name="eventId" direction="in"/>
            <arg type="v" name="data" direction="in"/><arg type="u" name="timestamp" direction="in"/></method>
          <method name="EventGroup"><arg type="a(isvu)" name="events" direction="in"/><arg type="ai" name="idErrors" direction="out"/></method>
          <method name="AboutToShow"><arg type="i" name="id" direction="in"/><arg type="b" name="needUpdate" direction="out"/></method>
          <method name="AboutToShowGroup"><arg type="ai" name="ids" direction="in"/><arg type="ai" name="updatesNeeded" direction="out"/>
            <arg type="ai" name="idErrors" direction="out"/></method>
          <signal name="ItemsPropertiesUpdated"><arg type="a(ia{sv})" name="updatedProps"/><arg type="a(ias)" name="removedProps"/></signal>
          <signal name="LayoutUpdated"><arg type="u" name="revision"/><arg type="i" name="parent"/></signal>
          <signal name="ItemActivationRequested"><arg type="i" name="id"/><arg type="u" name="timestamp"/></signal>
        </interface></node>
        """;

    private sealed class ItemHandler(StatusNotifierTray tray) : IPathMethodHandler
    {
        public string Path => ItemPath;
        public bool HandlesChildPaths => false;

        public ValueTask HandleMethodAsync(MethodContext ctx)
        {
            if (ctx.IsDBusIntrospectRequest)
            {
                Bus.ReplyIntrospect(ctx, ItemXml);
                return default;
            }
            if (ctx.IsPropertiesInterfaceRequest)
            {
                if (!Bus.ReplyProperties(ctx, ItemInterface, tray.ItemProperties()))
                    ctx.ReplyError("org.freedesktop.DBus.Error.UnknownInterface", "no such interface");
                return default;
            }
            if (ctx.Request.InterfaceAsString is { } i && i != ItemInterface)
            {
                ctx.ReplyUnknownMethodError();
                return default;
            }
            switch (ctx.Request.MemberAsString)
            {
                case "Activate":
                    tray.Raise(() => tray.Activated?.Invoke());
                    break;
                case "SecondaryActivate":
                    tray.Raise(() => tray.SecondaryActivated?.Invoke());
                    break;
                case "ContextMenu":
                case "Scroll":
                    break;
                default:
                    ctx.ReplyUnknownMethodError();
                    return default;
            }
            Bus.ReplyEmpty(ctx);
            return default;
        }
    }

    private sealed class MenuHandler(StatusNotifierTray tray) : IPathMethodHandler
    {
        public string Path => MenuPath;
        public bool HandlesChildPaths => false;

        public ValueTask HandleMethodAsync(MethodContext ctx)
        {
            if (ctx.IsDBusIntrospectRequest)
            {
                Bus.ReplyIntrospect(ctx, MenuXml);
                return default;
            }
            if (ctx.IsPropertiesInterfaceRequest)
            {
                if (!Bus.ReplyProperties(ctx, MenuInterface, MenuObjectProperties()))
                    ctx.ReplyError("org.freedesktop.DBus.Error.UnknownInterface", "no such interface");
                return default;
            }
            if (ctx.Request.InterfaceAsString is { } i && i != MenuInterface)
            {
                ctx.ReplyUnknownMethodError();
                return default;
            }
            DbusMenuNode menu;
            uint revision;
            lock (tray._lock)
            {
                menu = tray._menu;
                revision = tray._revision;
            }
            var r = ctx.Request.GetBodyReader();
            switch (ctx.Request.MemberAsString)
            {
                case "GetLayout":
                {
                    var parent = r.ReadInt32();
                    var depth = r.ReadInt32();
                    var names = r.ReadArrayOfString();
                    if (menu.Find(parent) is not { } node)
                    {
                        ctx.ReplyError("org.freedesktop.DBus.Error.InvalidArgs", $"no menu item {parent}");
                        break;
                    }
                    Bus.Reply(ctx, "u(ia{sv}av)", (ref MessageWriter w) =>
                    {
                        w.WriteUInt32(revision);
                        WriteNode(ref w, node, depth, names);
                    });
                    break;
                }
                case "GetGroupProperties":
                {
                    var ids = r.ReadArrayOfInt32();
                    var names = r.ReadArrayOfString();
                    var nodes = ids.Length == 0 ? menu.All().ToList() : ids.Select(menu.Find).OfType<DbusMenuNode>().ToList();
                    Bus.Reply(ctx, "a(ia{sv})", (ref MessageWriter w) =>
                    {
                        var a = w.WriteArrayStart(DBusType.Struct);
                        foreach (var n in nodes)
                        {
                            w.WriteStructureStart();
                            w.WriteInt32(n.Id);
                            WriteMenuProperties(ref w, DbusMenuModel.Filter(n.Properties, names));
                        }
                        w.WriteArrayEnd(a);
                    });
                    break;
                }
                case "GetProperty":
                {
                    var id = r.ReadInt32();
                    var name = r.ReadString();
                    if (menu.Find(id) is not { } node || !node.Properties.TryGetValue(name, out var v))
                    {
                        ctx.ReplyError("org.freedesktop.DBus.Error.InvalidArgs", $"no property {name} on menu item {id}");
                        break;
                    }
                    Bus.Reply(ctx, "v", MenuValue(v).WriteVariant);
                    break;
                }
                case "Event":
                {
                    var id = r.ReadInt32();
                    var eventId = r.ReadString();
                    tray.OnMenuEvent(id, eventId);
                    Bus.ReplyEmpty(ctx);
                    break;
                }
                case "EventGroup":
                {
                    var errors = new List<int>();
                    var end = r.ReadArrayStart(DBusType.Struct);
                    while (r.HasNext(end))
                    {
                        r.AlignStruct();
                        var id = r.ReadInt32();
                        var eventId = r.ReadString();
                        r.ReadVariantValue();
                        r.ReadUInt32();
                        if (menu.Find(id) is null) errors.Add(id);
                        else tray.OnMenuEvent(id, eventId);
                    }
                    Bus.Reply(ctx, "ai", (ref MessageWriter w) => w.WriteArray(errors.ToArray()));
                    break;
                }
                case "AboutToShow":
                    if (r.ReadInt32() == DbusMenuModel.RootId) tray.Raise(() => tray.MenuOpening?.Invoke());
                    Bus.Reply(ctx, "b", (ref MessageWriter w) => w.WriteBool(false));
                    break;
                case "AboutToShowGroup":
                {
                    var ids = r.ReadArrayOfInt32();
                    if (ids.Contains(DbusMenuModel.RootId)) tray.Raise(() => tray.MenuOpening?.Invoke());
                    var errors = ids.Where(id => menu.Find(id) is null).ToArray();
                    Bus.Reply(ctx, "aiai", (ref MessageWriter w) =>
                    {
                        w.WriteArray(Array.Empty<int>());
                        w.WriteArray(errors);
                    });
                    break;
                }
                default:
                    ctx.ReplyUnknownMethodError();
                    break;
            }
            return default;
        }
    }
}
