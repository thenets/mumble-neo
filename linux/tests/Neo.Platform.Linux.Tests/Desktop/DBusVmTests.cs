// The D-Bus services on a real bus: the launcher badge's signal and Query,
// the tray registered with GNOME's AppIndicator extension (its
// StatusNotifierWatcher) and its dbusmenu read back by a second connection,
// the GlobalShortcuts portal's session; and each one's "unavailable" on a
// private bus with nothing on it.

using Neo.Platform.Linux.Desktop;
using Neo.Platform.Linux.Desktop.DBus;
using Neo.Shell;
using Tmds.DBus.Protocol;

namespace Neo.Platform.Linux.Tests.Desktop;

[Collection("desktop session")]
public class BadgeVmTests
{
    [SessionBusFact]
    public async Task SetCountBroadcastsUpdateAndQueryAnswersTheSame()
    {
        using var badge = await LauncherEntryBadge.CreateAsync("org.thenets.NeoBadgeTest.desktop");
        using var listener = await Bus.ConnectSessionAsync();
        var got = new TaskCompletionSource<(string Uri, long Count, bool Visible)>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var watch = await listener.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = LauncherEntryBadge.Interface, Member = "Update", Path = badge.ObjectPath },
            static (m, _) =>
            {
                var r = m.GetBodyReader();
                var uri = r.ReadString();
                var props = r.ReadDictionaryOfStringToVariantValue();
                return (uri, props["count"].GetInt64(), props["count-visible"].GetBool());
            },
            n =>
            {
                if (n.HasValue && n.Value.Item2 == 5) got.TrySetResult(n.Value);
            }, false, ObserverFlags.None, null);

        Assert.Equal(0, badge.SetCount(5));
        var update = await got.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(("application://org.thenets.NeoBadgeTest.desktop", 5L, true), update);

        // A dock that starts later asks.
        var q = await listener.CallMethodAsync(QueryMessage(listener, badge), static (m, _) =>
        {
            var r = m.GetBodyReader();
            var uri = r.ReadString();
            var props = r.ReadDictionaryOfStringToVariantValue();
            return (uri, props["count"].GetInt64(), props["count-visible"].GetBool());
        }, null);
        Assert.Equal(("application://org.thenets.NeoBadgeTest.desktop", 5L, true), q);

        Assert.Equal(0, badge.SetCount(0));
        Assert.Equal(0, badge.Count);
    }

    private static MessageBuffer QueryMessage(DBusConnection c, LauncherEntryBadge badge)
    {
        using var w = c.GetMessageWriter();
        w.WriteMethodCallHeader(badge.UniqueName, badge.ObjectPath, LauncherEntryBadge.Interface, "Query", null, MessageFlags.None);
        return w.CreateMessage();
    }

    [LinuxFact]
    public async Task NoSessionBusIsUnavailable()
    {
        var e = await Assert.ThrowsAsync<DesktopServiceUnavailableException>(() => Bus.ConnectSessionAsync("unix:path=/nonexistent/neo-bus"));
        Assert.Contains("session bus", e.Message);
    }
}

[Collection("desktop session")]
public class TrayVmTests
{
    private static Task<VariantValue> Get(DBusConnection c, string dest, string path, string iface, string name) =>
        Bus.GetPropertyAsync(c, dest, path, iface, name);

    [DesktopFact]
    public async Task TheTrayRegistersWithTheWatcherAndServesItsMenu()
    {
        using var tray = await StatusNotifierTray.StartAsync(id: "neo-tray-test", title: "Mumble Neo test");
        Assert.True(tray.Registered);
        tray.SetIcon([TrayPixmap.FromRgba(new Neo.Core.RgbaImage(2, 2, [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0]))]);
        tray.SetToolTip("Mumble Neo: connected", "voice.example:8443");
        tray.SetMenu(
        [
            TrayItem.Note("Mumble Neo: connected"),
            TrayItem.Line,
            new("Mute", TrayAction.ToggleMute),
            new("Keep running in the tray when closed", TrayAction.ToggleCloseToTray, Checked: true),
            new("Quit Mumble Neo", TrayAction.Quit),
        ]);

        using var c = await Bus.ConnectSessionAsync();
        var items = await Get(c, StatusNotifierTray.WatcherName, StatusNotifierTray.WatcherPath, StatusNotifierTray.WatcherName,
            "RegisteredStatusNotifierItems");
        var registered = items.GetArray<string>();
        Assert.Contains(registered, s => s.Contains(tray.BusName, StringComparison.Ordinal) || s.Contains(OwnerOf(c, tray.BusName).Result, StringComparison.Ordinal));

        // The item's properties, as the host reads them.
        Assert.Equal("neo-tray-test", (await Get(c, tray.BusName, StatusNotifierTray.ItemPath, StatusNotifierTray.ItemInterface, "Id")).GetString());
        Assert.Equal("Communications", (await Get(c, tray.BusName, StatusNotifierTray.ItemPath, StatusNotifierTray.ItemInterface, "Category")).GetString());
        Assert.Equal("/MenuBar", (await Get(c, tray.BusName, StatusNotifierTray.ItemPath, StatusNotifierTray.ItemInterface, "Menu")).GetObjectPathAsString());
        var pixmaps = await Get(c, tray.BusName, StatusNotifierTray.ItemPath, StatusNotifierTray.ItemInterface, "IconPixmap");
        Assert.Equal(1, pixmaps.Count);
        var pm = pixmaps.GetItem(0);
        Assert.Equal(2, pm.GetItem(0).GetInt32());
        Assert.Equal(new byte[] { 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 0, 0, 0, 0 }, pm.GetItem(2).GetArray<byte>());
        var tip = await Get(c, tray.BusName, StatusNotifierTray.ItemPath, StatusNotifierTray.ItemInterface, "ToolTip");
        Assert.Equal("Mumble Neo: connected", tip.GetItem(2).GetString());
        Assert.Equal(3u, (await Get(c, tray.BusName, StatusNotifierTray.MenuPath, StatusNotifierTray.MenuInterface, "Version")).GetUInt32());

        // The menu's layout.
        var (revision, layout) = await GetLayout(c, tray.BusName);
        Assert.True(revision >= 1);
        Assert.Equal(0, layout.Id);
        Assert.Equal([1, 2, 3, 4, 5], layout.Children.Select(ch => ch.Id));
        Assert.Equal("separator", layout.Children[1].Props["type"].GetString());
        Assert.False(layout.Children[0].Props["enabled"].GetBool());
        Assert.Equal("Mute", layout.Children[2].Props["label"].GetString());
        Assert.Equal(1, layout.Children[3].Props["toggle-state"].GetInt32());

        // A click on "Mute", then a left click on the icon.
        var clicked = new TaskCompletionSource<TrayAction>(TaskCreationOptions.RunContinuationsAsynchronously);
        tray.MenuClicked += a => clicked.TrySetResult(a);
        var activated = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        tray.Activated += () => activated.TrySetResult();
        await Call(c, tray.BusName, StatusNotifierTray.MenuPath, StatusNotifierTray.MenuInterface, "Event", "isvu", (ref MessageWriter w) =>
        {
            w.WriteInt32(3);
            w.WriteString("clicked");
            w.WriteVariantInt32(0);
            w.WriteUInt32(0);
        });
        Assert.Equal(TrayAction.ToggleMute, await clicked.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        await Call(c, tray.BusName, StatusNotifierTray.ItemPath, StatusNotifierTray.ItemInterface, "Activate", "ii", (ref MessageWriter w) =>
        {
            w.WriteInt32(10);
            w.WriteInt32(10);
        });
        await activated.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // A new label is a property update; another item is a new layout revision.
        tray.SetMenu([TrayItem.Note("Mumble Neo: muted"), TrayItem.Line, new("Unmute", TrayAction.ToggleMute),
            new("Keep running in the tray when closed", TrayAction.ToggleCloseToTray, Checked: true), new("Quit Mumble Neo", TrayAction.Quit)]);
        var (sameRevision, relabeled) = await GetLayout(c, tray.BusName);
        Assert.Equal(revision, sameRevision);
        Assert.Equal("Unmute", relabeled.Children[2].Props["label"].GetString());
        tray.SetMenu([new("Quit Mumble Neo", TrayAction.Quit)]);
        var (newRevision, shorter) = await GetLayout(c, tray.BusName);
        Assert.True(newRevision > revision);
        Assert.Single(shorter.Children);
    }

    [SessionBusFact]
    public async Task WithoutAWatcherTheTrayIsUnavailable()
    {
        using var bus = PrivateBus.Start();
        using var c = await Bus.ConnectSessionAsync(bus.Address);
        var e = await Assert.ThrowsAsync<DesktopServiceUnavailableException>(() => StatusNotifierTray.StartAsync(connection: c));
        Assert.Contains("StatusNotifierWatcher", e.Message);
    }

    private static Task<string> OwnerOf(DBusConnection c, string name)
    {
        using var w = c.GetMessageWriter();
        w.WriteMethodCallHeader(Bus.DaemonName, Bus.DaemonPath, Bus.DaemonName, "GetNameOwner", "s", MessageFlags.None);
        w.WriteString(name);
        return c.CallMethodAsync(w.CreateMessage(), static (m, _) => m.GetBodyReader().ReadString(), null);
    }

    private static Task Call(DBusConnection c, string dest, string path, string iface, string member, string sig, BodyWriter body)
    {
        var w = c.GetMessageWriter();
        try
        {
            w.WriteMethodCallHeader(dest, path, iface, member, sig, MessageFlags.None);
            body(ref w);
            return c.CallMethodAsync(w.CreateMessage());
        }
        finally
        {
            w.Dispose();
        }
    }

    public sealed record Node(int Id, Dictionary<string, VariantValue> Props, List<Node> Children);

    private static Task<(uint, Node)> GetLayout(DBusConnection c, string dest)
    {
        using var w = c.GetMessageWriter();
        w.WriteMethodCallHeader(dest, StatusNotifierTray.MenuPath, StatusNotifierTray.MenuInterface, "GetLayout", "iias", MessageFlags.None);
        w.WriteInt32(0);
        w.WriteInt32(-1);
        w.WriteArray(Array.Empty<string>());
        return c.CallMethodAsync(w.CreateMessage(), static (m, _) =>
        {
            var r = m.GetBodyReader();
            var revision = r.ReadUInt32();
            r.AlignStruct();
            var id = r.ReadInt32();
            var props = r.ReadDictionaryOfStringToVariantValue();
            var children = r.ReadArrayOfVariantValue().Select(ToNode).ToList();
            return (revision, new Node(id, props, children));
        }, null);
    }

    private static Node ToNode(VariantValue v)
    {
        if (v.Type == VariantValueType.Variant) v = v.GetVariantValue();
        var props = new Dictionary<string, VariantValue>();
        var d = v.GetItem(1);
        for (var i = 0; i < d.Count; i++)
        {
            var kv = d.GetDictionaryEntry(i);
            props[kv.Key.GetString()] = kv.Value.Type == VariantValueType.Variant ? kv.Value.GetVariantValue() : kv.Value;
        }
        var kids = v.GetItem(2);
        var children = new List<Node>();
        for (var i = 0; i < kids.Count; i++) children.Add(ToNode(kids.GetItem(i)));
        return new Node(v.GetItem(0).GetInt32(), props, children);
    }
}

[Collection("desktop session")]
public class PortalVmTests
{
    private const string TestAppId = "org.thenets.NeoPlatformTest";

    /// <summary>
    /// GNOME 48 keeps approved shortcuts per app in dconf
    /// (org.gnome.settings-daemon.global-shortcuts); with them there, BindShortcuts
    /// asks nothing. The host Registry needs the app's .desktop file.
    /// </summary>
    private static void PreApprove(string appId, string id, string accel, string description)
    {
        var apps = Path.Combine(Neo.Platform.Linux.Identity.LinuxIdentityKeySource.DataHome, "applications");
        Directory.CreateDirectory(apps);
        File.WriteAllText(Path.Combine(apps, appId + ".desktop"), "[Desktop Entry]\nType=Application\nName=Neo platform test\nExec=true\nNoDisplay=true\n");
        const string list = "/org/gnome/settings-daemon/global-shortcuts/applications";
        var have = Run("dconf", "read", list).Trim();
        if (!have.Contains($"'{appId}'", StringComparison.Ordinal))
            Run("dconf", "write", list, have is "" or "@as []" ? $"['{appId}']" : have.TrimEnd(']') + $", '{appId}']");
        Run("dconf", "write", $"/org/gnome/settings-daemon/global-shortcuts/{appId}/shortcuts",
            $"[('{id}', {{'shortcuts': <['{accel}']>, 'description': <'{description}'>}})]");
    }

    private static string Run(string file, params string[] args)
    {
        var psi = new System.Diagnostics.ProcessStartInfo(file) { RedirectStandardOutput = true, UseShellExecute = false };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = System.Diagnostics.Process.Start(psi)!;
        var output = p.StandardOutput.ReadToEnd();
        p.WaitForExit();
        Assert.True(p.ExitCode == 0, $"{file} {string.Join(' ', args)} exited {p.ExitCode}");
        return output;
    }

    /// <summary>A key press and release through Mutter's RemoteDesktop API (a virtual keyboard in the compositor).</summary>
    private static async Task PressKeysym(uint keysym, TimeSpan hold)
    {
        using var keyboard = await RemoteDesktopKeyboard.StartAsync();
        await keyboard.KeysymAsync(keysym, true);
        await Task.Delay(hold);
        await keyboard.KeysymAsync(keysym, false);
        await Task.Delay(200);
    }

    /// <summary>The same by evdev code (what test mode's "sendkey" sends), held across calls.</summary>
    private static async Task PressKeycode(uint evdev, TimeSpan hold)
    {
        using var keyboard = await RemoteDesktopKeyboard.StartAsync();
        await keyboard.KeyAsync(evdev, true);
        Assert.Contains(evdev, keyboard.Held);
        await Task.Delay(hold);
        await keyboard.KeyAsync(evdev, false);
        Assert.Empty(keyboard.Held);
        await Task.Delay(200);
    }

    private static MessageBuffer Message(DBusConnection c, string dest, string path, string iface, string member, string? sig, BodyWriter? body)
    {
        var w = c.GetMessageWriter();
        try
        {
            w.WriteMethodCallHeader(dest, path, iface, member, sig, MessageFlags.None);
            body?.Invoke(ref w);
            return w.CreateMessage();
        }
        finally
        {
            w.Dispose();
        }
    }

    [DesktopFact]
    public async Task APreApprovedShortcutIsBoundAndItsKeyIsPressThenRelease()
    {
        PreApprove(TestAppId, "ptt", "F9", "Push to talk");
        using var portal = await GlobalShortcutsPortal.StartAsync(TestAppId, timeout: TimeSpan.FromSeconds(20));
        Assert.Equal(TestAppId, portal.RegisteredAppId);
        var reg = new Neo.Core.GlobalKeyPlan.Registration(1, Neo.Core.KeyCodes.VkF1 + 8, Neo.Core.KeyModifiers.None,
            new Neo.Core.GlobalKeyPlan.HotKeyAction.PushToTalk(), "F9", "ptt");
        var bound = await portal.BindAsync([reg]);
        var b = Assert.Single(bound);
        Assert.Equal("ptt", b.Id);
        Assert.Contains("F9", b.TriggerDescription);

        var down = new TaskCompletionSource<Neo.Core.GlobalKeyPlan.Registration>(TaskCreationOptions.RunContinuationsAsynchronously);
        var up = new TaskCompletionSource<Neo.Core.GlobalKeyPlan.Registration>(TaskCreationOptions.RunContinuationsAsynchronously);
        portal.KeyDown += r => down.TrySetResult(r);
        portal.KeyUp += r => up.TrySetResult(r);
        // The shell fires these grabs in its normal mode only (ActionMode.NORMAL): not
        // while the Activities overview is open, which org.gnome.Shell's OverviewActive
        // closes. The grab lands just after the portal's answer: give it a moment,
        // and one more press.
        using (var shell = await Bus.ConnectSessionAsync())
        {
            await shell.CallMethodAsync(Message(shell, "org.gnome.Shell", "/org/gnome/Shell", Bus.PropertiesInterface, "Set", "ssv",
                (ref MessageWriter w) =>
                {
                    w.WriteString("org.gnome.Shell");
                    w.WriteString("OverviewActive");
                    w.WriteVariantBool(false);
                }));
        }
        await Task.Delay(500);
        await PressKeysym(0xFFC6 /* XK_F9 */, TimeSpan.FromMilliseconds(400));
        if (await Task.WhenAny(down.Task, Task.Delay(3000)) != down.Task)
            await PressKeysym(0xFFC6, TimeSpan.FromMilliseconds(400));
        Assert.Same(reg, await down.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Same(reg, await up.Task.WaitAsync(TimeSpan.FromSeconds(5)));
    }

    /// <summary>
    /// What the VM suite's voice step does: F14 (a key GNOME leaves alone; F13 is
    /// XF86Tools, which opens Settings) pre-approved as push to talk (as its keysym, XF86Launch5), pressed by its evdev code through
    /// RemoteDesktopKeyboard, which closes the overview itself.
    /// </summary>
    /// <summary>
    /// xdg-desktop-portal-gnome can restart under a running app (seen in the
    /// VM suite): the session the app created at start is gone from it, and
    /// BindShortcuts answers 2 with nothing bound ("Tried to bind shortcuts on
    /// non-existing …/session/…"). The bind must survive that.
    /// </summary>
    [DesktopFact]
    public async Task ABindSurvivesTheGnomePortalRestarting()
    {
        PreApprove(TestAppId, "ptt", "XF86Launch5", "Push to talk");
        using var portal = await GlobalShortcutsPortal.StartAsync(TestAppId, timeout: TimeSpan.FromSeconds(20));
        Run("systemctl", "--user", "restart", "xdg-desktop-portal-gnome.service");
        await Task.Delay(1500);
        var reg = new Neo.Core.GlobalKeyPlan.Registration(1, Neo.Core.KeyCodes.Key("F14") ?? 0x7D, Neo.Core.KeyModifiers.None,
            new Neo.Core.GlobalKeyPlan.HotKeyAction.PushToTalk(), "F14", "ptt");
        var b = Assert.Single(await portal.BindAsync([reg]));
        Assert.Equal("ptt", b.Id);
    }

    [DesktopFact]
    public async Task F14PressedByKeycodeReachesThePortal()
    {
        PreApprove(TestAppId, "ptt", "XF86Launch5", "Push to talk"); // what GNOME stores for the F14 key (XdgShortcuts)
        using var portal = await GlobalShortcutsPortal.StartAsync(TestAppId, timeout: TimeSpan.FromSeconds(20));
        var reg = new Neo.Core.GlobalKeyPlan.Registration(1, Neo.Core.KeyCodes.Key("F14") ?? 0x7D, Neo.Core.KeyModifiers.None,
            new Neo.Core.GlobalKeyPlan.HotKeyAction.PushToTalk(), "F14", "ptt");
        var b = Assert.Single(await portal.BindAsync([reg]));
        Assert.False(string.IsNullOrEmpty(b.TriggerDescription));
        var down = new TaskCompletionSource<Neo.Core.GlobalKeyPlan.Registration>(TaskCreationOptions.RunContinuationsAsynchronously);
        var up = new TaskCompletionSource<Neo.Core.GlobalKeyPlan.Registration>(TaskCreationOptions.RunContinuationsAsynchronously);
        portal.KeyDown += r => down.TrySetResult(r);
        portal.KeyUp += r => up.TrySetResult(r);
        await Task.Delay(500);
        await PressKeycode(184 /* KEY_F14 */, TimeSpan.FromMilliseconds(400));
        if (await Task.WhenAny(down.Task, Task.Delay(3000)) != down.Task)
            await PressKeycode(184, TimeSpan.FromMilliseconds(400));
        Assert.Same(reg, await down.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Same(reg, await up.Task.WaitAsync(TimeSpan.FromSeconds(5)));
    }

    [DesktopFact]
    public async Task ThePortalHasGlobalShortcutsAndASession()
    {
        using var portal = await GlobalShortcutsPortal.StartAsync(timeout: TimeSpan.FromSeconds(20));
        Assert.True(portal.Version >= 1, $"version {portal.Version}");
        Assert.StartsWith("/org/freedesktop/portal/desktop/session/", portal.SessionHandle);
    }

    [SessionBusFact]
    public async Task WithoutAPortalGlobalKeysAreUnavailable()
    {
        using var bus = PrivateBus.Start();
        var e = await Assert.ThrowsAsync<DesktopServiceUnavailableException>(() =>
            GlobalShortcutsPortal.StartAsync(timeout: TimeSpan.FromSeconds(5), busAddress: bus.Address));
        Assert.Contains("portal", e.Message);
    }

}
