// Global hot keys on Linux: the XDG GlobalShortcuts portal
// (org.freedesktop.portal.GlobalShortcuts), the one way a Wayland client
// gets keys while another app has focus. Activated and Deactivated give
// press and release, which push-to-talk needs. The Windows counterpart is
// GlobalKeyHook (WH_KEYBOARD_LL), the Mac's CarbonHotkeys.
//
//   - StartAsync: on a connection of its own, registers the host app's id
//     with org.freedesktop.host.portal.Registry when not sandboxed (a Flatpak
//     has its id already; it must come before any other portal call on the
//     connection), checks the portal has the interface (its "version"), and
//     creates a session (CreateSession, answered through a Request's
//     Response signal).
//   - SetPlan (IGlobalKeySource): binds GlobalKeyPlan's registrations as
//     shortcuts (XdgShortcuts: id = slot, a description, a preferred
//     trigger). The desktop decides: GNOME shows a dialog the first time an
//     app binds shortcuts, then remembers them per app; KDE likewise. The
//     triggers actually bound (Bound) may differ from the preferred ones.
//   - Activated(id) raises KeyDown with that slot's registration, Deactivated
//     KeyUp; auto-repeat does not reach us. A plan without a held key lets go
//     of it, as GlobalKeyHook does.
//
// Unavailable, as Windows reports a refused hook: StartAsync throws
// DesktopServiceUnavailableException when there is no session bus, no
// xdg-desktop-portal, or no GlobalShortcuts in it (X11 sessions, GNOME before
// 48, wlroots portals); a later failure (the user dismissed the dialog, the
// portal refused the binding) raises Failed with the sentence, and InstallAsync
// hands either to KeyRouter.AttachGlobal(null, why), which the Shortcuts pane
// shows next to every global key. Unlike the Windows hook, a bound shortcut is
// grabbed by the compositor: the focused app no longer sees that key.
//
// Events are raised on the SynchronizationContext given (the UI thread).
// Test seam: Inject runs an Activated/Deactivated through the same matching.

using System.Runtime.Versioning;
using Neo.Core;
using Neo.Platform.Linux.Desktop.DBus;
using Neo.Shell;
using Tmds.DBus.Protocol;

namespace Neo.Platform.Linux.Desktop;

/// <summary>A shortcut the portal bound: its id (the slot), description, and the trigger the desktop shows ("Ctrl+Shift+Space").</summary>
public sealed record BoundShortcut(string Id, string Description, string TriggerDescription);

[SupportedOSPlatform("linux")]
public sealed class GlobalShortcutsPortal : IGlobalKeySource, IDisposable
{
    public const string PortalName = "org.freedesktop.portal.Desktop";
    public const string PortalPath = "/org/freedesktop/portal/desktop";
    public const string Interface = "org.freedesktop.portal.GlobalShortcuts";
    public const string RequestInterface = "org.freedesktop.portal.Request";
    public const string SessionInterface = "org.freedesktop.portal.Session";
    public const string RegistryInterface = "org.freedesktop.host.portal.Registry";
    public const string DefaultAppId = "org.thenets.MumbleNeo";

    private static int s_tokens;

    private readonly DBusConnection _connection;
    private readonly SynchronizationContext? _context;
    private readonly object _lock = new();
    private readonly SemaphoreSlim _bindGate = new(1, 1);
    private readonly List<IDisposable> _watches = [];
    private readonly HeldShortcuts _held = new();
    private IReadOnlyList<BoundShortcut> _bound = [];
    private string _boundKey = "";
    private int _planVersion;
    private bool _disposed;

    private GlobalShortcutsPortal(DBusConnection connection, SynchronizationContext? context)
    {
        _connection = connection;
        _context = context;
    }

    /// <summary>The portal interface's version (1, or 2 with ConfigureShortcuts).</summary>
    public uint Version { get; private set; }

    /// <summary>The app id registered with the host Registry (null: sandboxed, none given, or no Registry).</summary>
    public string? RegisteredAppId { get; private set; }

    public string SessionHandle { get; private set; } = "";

    /// <summary>What the portal bound last (the triggers the desktop chose).</summary>
    public IReadOnlyList<BoundShortcut> Bound
    {
        get
        {
            lock (_lock) return _bound;
        }
    }

    /// <summary>How long a request (CreateSession, BindShortcuts, which may show a dialog) may take; null waits.</summary>
    public TimeSpan? RequestTimeout { get; set; }

    public event Action<GlobalKeyPlan.Registration>? KeyDown;
    public event Action<GlobalKeyPlan.Registration>? KeyUp;

    /// <summary>The shortcuts cannot work after all (dismissed, refused, the portal went away): the sentence to show.</summary>
    public event Action<string>? Failed;

    /// <summary>What the desktop bound changed (Bound): a bind answered, a session emptied, ShortcutsChanged. Raised on the context.</summary>
    public event Action? BoundChanged;

    /// <summary>Every Activated/Deactivated the portal sent for this session (id, down): diagnostics and tests. Raised on the D-Bus thread.</summary>
    public event Action<string, bool>? RawEvent;

    /// <summary>Connect, register the app id (host apps), check the portal and create the session.</summary>
    /// <param name="busAddress">Another bus than the session's (tests).</param>
    public static async Task<GlobalShortcutsPortal> StartAsync(string? appId = DefaultAppId, SynchronizationContext? context = null,
        TimeSpan? timeout = null, string? busAddress = null)
    {
        var c = await Bus.ConnectSessionAsync(busAddress).ConfigureAwait(false);
        var p = new GlobalShortcutsPortal(c, context) { RequestTimeout = timeout ?? TimeSpan.FromSeconds(30) };
        try
        {
            await p.InitAsync(appId).ConfigureAwait(false);
            p.RequestTimeout = timeout;
            return p;
        }
        catch (Exception e)
        {
            p.Dispose();
            if (e is DesktopServiceUnavailableException) throw;
            throw new DesktopServiceUnavailableException($"the global shortcuts portal failed ({e.Message})", e);
        }
    }

    /// <summary>
    /// Start the portal and give it to the router; when it is not there, the
    /// router is told why (the Shortcuts pane shows it). Call on the UI thread.
    /// </summary>
    public static async Task<GlobalShortcutsPortal?> InstallAsync(KeyRouter router, string? appId = DefaultAppId)
    {
        GlobalShortcutsPortal p;
        try
        {
            p = await StartAsync(appId, SynchronizationContext.Current);
        }
        catch (Exception e)
        {
            Log.Error("global keys: no GlobalShortcuts portal", e);
            router.AttachGlobal(null, e.Message);
            return null;
        }
        p.Failed += why =>
        {
            Log.Info($"global keys: {why}");
            router.AttachGlobal(null, why);
        };
        router.AttachGlobal(p);
        return p;
    }

    private async Task InitAsync(string? appId)
    {
        // xdg-desktop-portal is D-Bus activatable: the first call starts it.
        if (appId is not null && !File.Exists("/.flatpak-info"))
        {
            try
            {
                await _connection.CallMethodAsync(RegisterMessage(appId)).ConfigureAwait(false);
                RegisteredAppId = appId;
            }
            catch (DBusErrorReplyException e)
            {
                // xdg-desktop-portal before 1.19 has no Registry: the app id comes from the systemd unit, or is empty.
                Log.Info($"global keys: the host app registry refused {appId} ({e.ErrorName}: {e.ErrorMessage}); the portal identifies the app on its own");
            }
        }
        try
        {
            var v = await Bus.GetPropertyAsync(_connection, PortalName, PortalPath, Interface, "version").ConfigureAwait(false);
            Version = v.Type == VariantValueType.UInt32 ? v.GetUInt32() : 1;
        }
        catch (DBusErrorReplyException e)
        {
            throw new DesktopServiceUnavailableException(e.ErrorName == "org.freedesktop.DBus.Error.ServiceUnknown"
                ? "there is no desktop portal (xdg-desktop-portal) on the session bus"
                : "the desktop portal has no global shortcuts (GlobalShortcuts needs GNOME 48, KDE Plasma 5.27 or newer, on Wayland)", e);
        }
        _watches.Add(await WatchAsync("Activated", true).ConfigureAwait(false));
        _watches.Add(await WatchAsync("Deactivated", false).ConfigureAwait(false));
        _watches.Add(await _connection.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = Interface, Member = "ShortcutsChanged", Path = PortalPath },
            static (m, _) =>
            {
                var r = m.GetBodyReader();
                var session = r.ReadObjectPathAsString();
                return (session, ReadShortcuts(ref r));
            },
            n =>
            {
                if (!n.HasValue || n.Value.session != SessionHandle) return;
                lock (_lock) _bound = n.Value.Item2;
                RaiseBoundChanged();
            }, false, ObserverFlags.None, null).ConfigureAwait(false));
        await CreateSessionAsync().ConfigureAwait(false);
    }

    private MessageBuffer RegisterMessage(string appId)
    {
        using var w = _connection.GetMessageWriter();
        w.WriteMethodCallHeader(PortalName, PortalPath, RegistryInterface, "Register", "sa{sv}", MessageFlags.None);
        w.WriteString(appId);
        w.WriteDictionary(new Dictionary<string, VariantValue>());
        return w.CreateMessage();
    }

    private ValueTask<IDisposable> WatchAsync(string member, bool down) =>
        _connection.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = Interface, Member = member, Path = PortalPath },
            static (m, _) =>
            {
                var r = m.GetBodyReader();
                return (r.ReadObjectPathAsString(), r.ReadString());
            },
            n =>
            {
                if (n.HasValue && n.Value.Item1 == SessionHandle) OnShortcut(n.Value.Item2, down);
            }, false, ObserverFlags.None, null);

    private async Task CreateSessionAsync()
    {
        var (code, results) = await RequestAsync("CreateSession", "a{sv}", (token, w) => (ref MessageWriter m) =>
            m.WriteDictionary(new Dictionary<string, VariantValue>
            {
                ["handle_token"] = VariantValue.String(token),
                ["session_handle_token"] = VariantValue.String(w),
            })).ConfigureAwait(false);
        if (code != 0) throw new DesktopServiceUnavailableException($"the desktop refused a global shortcuts session (response {code})");
        if (!results.TryGetValue("session_handle", out var h))
            throw new DesktopServiceUnavailableException("the global shortcuts portal returned no session");
        SessionHandle = h.Type == VariantValueType.ObjectPath ? h.GetObjectPathAsString() : h.GetString();
    }

    public void SetPlan(IReadOnlyList<GlobalKeyPlan.Registration> plan)
    {
        List<GlobalKeyPlan.Registration> released;
        int version;
        lock (_lock)
        {
            released = _held.SetPlan(plan);
            version = ++_planVersion;
        }
        foreach (var r in released) Raise(KeyUp, r);
        _ = BindLatestAsync(version);
    }

    public IReadOnlyList<GlobalKeyPlan.Registration> Plan
    {
        get
        {
            lock (_lock) return _held.Plan;
        }
    }

    /// <summary>Bind the plan as it is when this runs (a newer SetPlan supersedes an older one).</summary>
    private async Task BindLatestAsync(int version)
    {
        await _bindGate.WaitAsync().ConfigureAwait(false);
        try
        {
            GlobalKeyPlan.Registration[] plan;
            lock (_lock)
            {
                if (version != _planVersion || _disposed) return;
                plan = [.. _held.Plan];
            }
            await BindCoreAsync(plan).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            Log.Error("global keys: BindShortcuts", e);
            if (!_disposed) RaiseFailed(e is DesktopServiceUnavailableException ? e.Message : $"the desktop refused the global shortcuts ({e.Message})");
        }
        finally
        {
            _bindGate.Release();
        }
    }

    /// <summary>Bind these registrations now and return what was bound (tests await this; SetPlan does it in the background).</summary>
    public async Task<IReadOnlyList<BoundShortcut>> BindAsync(IReadOnlyList<GlobalKeyPlan.Registration> plan)
    {
        List<GlobalKeyPlan.Registration> released;
        lock (_lock)
        {
            released = _held.SetPlan(plan);
            _planVersion++;
        }
        foreach (var r in released) Raise(KeyUp, r);
        await _bindGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await BindCoreAsync([.. plan]).ConfigureAwait(false);
            return Bound;
        }
        finally
        {
            _bindGate.Release();
        }
    }

    private async Task BindCoreAsync(GlobalKeyPlan.Registration[] plan)
    {
        var shortcuts = plan.Select(XdgShortcuts.For).ToList();
        var key = string.Join("\n", shortcuts.Select(s => $"{s.Id}\t{s.Description}\t{s.PreferredTrigger}"));
        lock (_lock)
        {
            if (key == _boundKey) return;
        }
        if (shortcuts.Count == 0)
        {
            // Nothing wanted: a fresh session holds no grabs (closing releases them).
            await RecreateSessionAsync().ConfigureAwait(false);
            lock (_lock)
            {
                _bound = [];
                _boundKey = key;
            }
            RaiseBoundChanged();
            return;
        }
        bool rebind;
        lock (_lock) rebind = _boundKey.Length > 0;
        // A session binds once (GNOME: "Session already has bound shortcuts"):
        // a new plan goes to a new session, and closing the old one ungrabs its keys.
        if (rebind) await RecreateSessionAsync().ConfigureAwait(false);
        (uint Code, Dictionary<string, VariantValue> Results) reply = await BindRequestAsync(shortcuts).ConfigureAwait(false);
        var bound = reply.Results.TryGetValue("shortcuts", out var v) ? ParseShortcuts(v) : [];
        if (reply.Code == 2 && bound.Count == 0)
        {
            // xdg-desktop-portal-gnome restarted under us (it does, while the
            // app runs): the session we created is gone from it ("Tried to bind
            // shortcuts on non-existing …/session/…") and the bind fails with 2
            // and nothing bound. Once more, in a new session.
            Log.Info("global keys: the bind failed with nothing bound; again in a new session (the portal backend may have restarted)");
            await RecreateSessionAsync().ConfigureAwait(false);
            reply = await BindRequestAsync(shortcuts).ConfigureAwait(false);
            bound = reply.Results.TryGetValue("shortcuts", out v) ? ParseShortcuts(v) : [];
        }
        // GNOME 48 (xdg-desktop-portal-gnome 48.0) answers 2 ("other") to a
        // successful bind (dialog or stored approval), although it grabbed them and sends
        // them back: bound shortcuts count as bound, whatever the code.
        if (reply.Code == 2 && bound.Count > 0)
            Log.Info($"global keys: the portal answered {reply.Code} but bound {bound.Count} shortcut(s); taking them");
        else if (reply.Code == 1)
            throw new DesktopServiceUnavailableException("the global shortcuts were not allowed (the desktop's dialog was dismissed)");
        else if (reply.Code != 0)
            throw new DesktopServiceUnavailableException($"the desktop refused the global shortcuts (response {reply.Code})");
        lock (_lock)
        {
            _bound = bound;
            _boundKey = key;
        }
        RaiseBoundChanged();
    }

    private Task<(uint, Dictionary<string, VariantValue>)> BindRequestAsync(List<XdgShortcut> shortcuts) =>
        RequestAsync("BindShortcuts", "oa(sa{sv})sa{sv}", (token, _) => (ref MessageWriter w) =>
        {
            w.WriteObjectPath(SessionHandle);
            var a = w.WriteArrayStart(DBusType.Struct);
            foreach (var s in shortcuts)
            {
                w.WriteStructureStart();
                w.WriteString(s.Id);
                var props = new Dictionary<string, VariantValue> { ["description"] = VariantValue.String(s.Description) };
                if (s.PreferredTrigger is { } t) props["preferred_trigger"] = VariantValue.String(t);
                w.WriteDictionary(props);
            }
            w.WriteArrayEnd(a);
            w.WriteString(""); // parent window: none (the dialog is not attached)
            w.WriteDictionary(new Dictionary<string, VariantValue> { ["handle_token"] = VariantValue.String(token) });
        });

    private async Task RecreateSessionAsync()
    {
        await CloseSessionAsync().ConfigureAwait(false);
        lock (_lock) _boundKey = "";
        await CreateSessionAsync().ConfigureAwait(false);
    }

    private async Task CloseSessionAsync()
    {
        if (SessionHandle.Length == 0) return;
        var handle = SessionHandle;
        SessionHandle = "";
        try
        {
            await _connection.CallMethodAsync(SessionCloseMessage(handle)).ConfigureAwait(false);
        }
        catch (Exception e) when (e is DBusErrorReplyException or DBusConnectionException)
        {
        }
    }

    private MessageBuffer SessionCloseMessage(string handle)
    {
        using var w = _connection.GetMessageWriter();
        w.WriteMethodCallHeader(PortalName, handle, SessionInterface, "Close", null, MessageFlags.None);
        return w.CreateMessage();
    }

    /// <summary>
    /// A portal request: subscribe to the Response of the Request object the
    /// handle token predicts, call the method, wait for the Response.
    /// </summary>
    private async Task<(uint, Dictionary<string, VariantValue>)> RequestAsync(string method, string signature,
        Func<string, string, BodyWriter> args)
    {
        var n = Interlocked.Increment(ref s_tokens);
        var token = $"neo_{Environment.ProcessId}_{n}";
        var sessionToken = $"neo_session_{Environment.ProcessId}_{n}";
        var sender = (_connection.UniqueName ?? "").TrimStart(':').Replace('.', '_');
        var path = $"{PortalPath}/request/{sender}/{token}";
        var done = new TaskCompletionSource<(uint, Dictionary<string, VariantValue>)>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var watch = await _connection.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = RequestInterface, Member = "Response", Path = path },
            static (m, _) =>
            {
                var r = m.GetBodyReader();
                return (r.ReadUInt32(), r.ReadDictionaryOfStringToVariantValue());
            },
            note =>
            {
                if (note.HasValue) done.TrySetResult(note.Value);
                else if (note.IsCompletion) done.TrySetException(note.CompletionReason ?? new DBusConnectionClosedException("the D-Bus connection closed"));
            }, false, ObserverFlags.None, null).ConfigureAwait(false);
        var handle = await _connection.CallMethodAsync(CallMessage(method, signature, args(token, sessionToken)),
            static (m, _) => m.GetBodyReader().ReadObjectPathAsString(), null).ConfigureAwait(false);
        if (handle != path) Log.Info($"global keys: the portal's request {handle} is not the predicted {path}");
        if (RequestTimeout is { } t)
        {
            var winner = await Task.WhenAny(done.Task, Task.Delay(t)).ConfigureAwait(false);
            if (winner != done.Task)
            {
                _ = CloseRequestAsync(handle);
                throw new DesktopServiceUnavailableException($"the desktop did not answer {method} within {t.TotalSeconds:0} s (a dialog waiting for the user?)");
            }
        }
        return await done.Task.ConfigureAwait(false);
    }

    private MessageBuffer CallMessage(string method, string signature, BodyWriter body)
    {
        var w = _connection.GetMessageWriter();
        try
        {
            w.WriteMethodCallHeader(PortalName, PortalPath, Interface, method, signature, MessageFlags.None);
            body(ref w);
            return w.CreateMessage();
        }
        finally
        {
            w.Dispose();
        }
    }

    private async Task CloseRequestAsync(string handle)
    {
        try
        {
            using var w = _connection.GetMessageWriter();
            w.WriteMethodCallHeader(PortalName, handle, RequestInterface, "Close", null, MessageFlags.NoReplyExpected);
            _connection.TrySendMessage(w.CreateMessage());
        }
        catch (Exception)
        {
        }
        await Task.CompletedTask.ConfigureAwait(false);
    }

    private static List<BoundShortcut> ReadShortcuts(ref Reader r)
    {
        var list = new List<BoundShortcut>();
        var end = r.ReadArrayStart(DBusType.Struct);
        while (r.HasNext(end))
        {
            r.AlignStruct();
            var id = r.ReadString();
            var props = r.ReadDictionaryOfStringToVariantValue();
            list.Add(new BoundShortcut(id, Str(props, "description"), Str(props, "trigger_description")));
        }
        return list;
    }

    /// <summary>a(sa{sv}) from a Response's results.</summary>
    internal static List<BoundShortcut> ParseShortcuts(VariantValue v)
    {
        var list = new List<BoundShortcut>();
        if (v.Type == VariantValueType.Variant) v = v.GetVariantValue();
        if (v.Type != VariantValueType.Array) return list;
        for (var i = 0; i < v.Count; i++)
        {
            var item = v.GetItem(i);
            if (item.Type != VariantValueType.Struct || item.Count < 2) continue;
            var id = item.GetItem(0).GetString();
            var dict = item.GetItem(1);
            string description = "", trigger = "";
            for (var j = 0; j < dict.Count; j++)
            {
                var kv = dict.GetDictionaryEntry(j);
                var value = kv.Value.Type == VariantValueType.Variant ? kv.Value.GetVariantValue() : kv.Value;
                if (value.Type != VariantValueType.String) continue;
                switch (kv.Key.GetString())
                {
                    case "description": description = value.GetString(); break;
                    case "trigger_description": trigger = value.GetString(); break;
                }
            }
            list.Add(new BoundShortcut(id, description, trigger));
        }
        return list;
    }

    private static string Str(Dictionary<string, VariantValue> d, string key) =>
        d.TryGetValue(key, out var v) && (v.Type == VariantValueType.Variant ? v.GetVariantValue() : v) is { Type: VariantValueType.String } s
            ? s.GetString()
            : "";

    /// <summary>Test seam: one Activated (down) or Deactivated through the matching, as if the portal had sent it.</summary>
    public void Inject(string id, bool down) => OnShortcut(id, down);

    private void OnShortcut(string id, bool down)
    {
        RawEvent?.Invoke(id, down);
        GlobalKeyPlan.Registration? raise;
        lock (_lock) raise = down ? _held.Press(id) : _held.Release(id);
        if (raise is not null) Raise(down ? KeyDown : KeyUp, raise);
    }

    private void Raise(Action<GlobalKeyPlan.Registration>? handler, GlobalKeyPlan.Registration r)
    {
        if (handler is null) return;
        if (_context is { } c) c.Post(_ => handler(r), null);
        else handler(r);
    }

    private void RaiseBoundChanged()
    {
        var h = BoundChanged;
        if (h is null) return;
        if (_context is { } c) c.Post(_ => h(), null);
        else h();
    }

    private void RaiseFailed(string why)
    {
        var h = Failed;
        if (h is null) return;
        if (_context is { } c) c.Post(_ => h(why), null);
        else h(why);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        foreach (var w in _watches) w.Dispose();
        _watches.Clear();
        try
        {
            if (SessionHandle.Length > 0) _connection.TrySendMessage(SessionCloseMessage(SessionHandle));
        }
        catch (Exception)
        {
        }
        _connection.Dispose();
    }
}
