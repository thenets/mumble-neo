// The pure parts of the desktop services: the dbusmenu tree from TrayModel's
// items, the tray pixmap byte order, the portal's shortcut triggers, the
// launcher entry's object path and the chat notifications' glue. No D-Bus,
// no native library: these run on the host too.

using Neo.Core;
using Neo.Platform.Linux.Desktop;
using Neo.Shell;

namespace Neo.Platform.Linux.Tests.Desktop;

public class DbusMenuModelTests
{
    private static readonly List<TrayItem> Items =
    [
        TrayItem.Note("Mumble Neo: connected (voice.example:8443)"),
        TrayItem.Line,
        new("Mute", TrayAction.ToggleMute),
        new("Disconnect", TrayAction.Disconnect, Enabled: false),
        new("Keep running in the tray when closed", TrayAction.ToggleCloseToTray, Checked: true),
        new("Quit my_app", TrayAction.Quit),
    ];

    [Fact]
    public void RootHoldsTheItemsInOrderWithIdsFromOne()
    {
        var root = DbusMenuModel.Build(Items);
        Assert.Equal(DbusMenuModel.RootId, root.Id);
        Assert.Equal("submenu", root.Properties["children-display"]);
        Assert.Equal([1, 2, 3, 4, 5, 6], root.Children.Select(c => c.Id));
        Assert.Equal(TrayAction.ToggleMute, root.Children[2].Action);
        Assert.Same(root.Children[3], root.Find(4));
        Assert.Null(root.Find(99));
        Assert.Equal(7, root.All().Count());
    }

    [Fact]
    public void PropertiesOnlyCarryWhatDiffersFromTheDefaults()
    {
        var root = DbusMenuModel.Build(Items);
        var note = root.Children[0].Properties;
        Assert.Equal(false, note["enabled"]);
        Assert.False(note.ContainsKey("type"));

        Assert.Equal(new Dictionary<string, object> { ["type"] = "separator" }, root.Children[1].Properties);
        Assert.Equal(new Dictionary<string, object> { ["label"] = "Mute" }, root.Children[2].Properties);
        Assert.Equal(false, root.Children[3].Properties["enabled"]);

        var check = root.Children[4].Properties;
        Assert.Equal("checkmark", check["toggle-type"]);
        Assert.Equal(1, check["toggle-state"]);

        // A literal underscore is doubled (one alone marks a mnemonic).
        Assert.Equal("Quit my__app", root.Children[5].Properties["label"]);
    }

    [Fact]
    public void FilterKeepsTheNamedPropertiesOrAllWhenNoneAreNamed()
    {
        var p = DbusMenuModel.Build(Items).Children[4].Properties;
        Assert.Same(p, DbusMenuModel.Filter(p, []));
        Assert.Equal(["label"], DbusMenuModel.Filter(p, ["label", "icon-name"]).Keys);
    }

    [Fact]
    public void ChangedPropertiesNamesTheItemsThatChangedOrNullForANewShape()
    {
        var before = DbusMenuModel.Build(Items);
        var toggled = Items.ToList();
        toggled[2] = new("Unmute", TrayAction.ToggleMute);
        toggled[4] = toggled[4] with { Checked = false };
        var changed = DbusMenuModel.ChangedProperties(before, DbusMenuModel.Build(toggled));
        Assert.NotNull(changed);
        Assert.Equal([3, 5], changed.Select(n => n.Id));

        Assert.Empty(DbusMenuModel.ChangedProperties(before, DbusMenuModel.Build(Items))!);

        // One item more, or an item turned separator: a new layout.
        Assert.Null(DbusMenuModel.ChangedProperties(before, DbusMenuModel.Build([.. Items, new("Show", TrayAction.Show)])));
        var shape = Items.ToList();
        shape[2] = TrayItem.Line;
        Assert.Null(DbusMenuModel.ChangedProperties(before, DbusMenuModel.Build(shape)));
    }
}

public class TrayPixmapTests
{
    [Fact]
    public void RgbaBecomesArgbInNetworkOrder()
    {
        var image = new RgbaImage(2, 1, [10, 20, 30, 40, 1, 2, 3, 255]);
        var p = TrayPixmap.FromRgba(image);
        Assert.Equal(2, p.Width);
        Assert.Equal(1, p.Height);
        Assert.Equal(new byte[] { 40, 10, 20, 30, 255, 1, 2, 3 }, p.Argb);
    }
}

public class XdgShortcutsTests
{
    [Theory]
    [InlineData("Space", KeyModifiers.Control | KeyModifiers.Shift, "CTRL+SHIFT+space")]
    [InlineData("F13", KeyModifiers.None, "XF86Tools")]
    [InlineData("F18", KeyModifiers.None, "XF86Launch9")]
    [InlineData("F20", KeyModifiers.None, "XF86AudioMicMute")]
    [InlineData("F19", KeyModifiers.None, "F19")]
    [InlineData("F12", KeyModifiers.None, "F12")]
    [InlineData("KeyT", KeyModifiers.Alt | KeyModifiers.Win, "ALT+LOGO+t")]
    [InlineData("Digit4", KeyModifiers.None, "4")]
    [InlineData("Numpad5", KeyModifiers.None, "KP_5")]
    [InlineData("NumpadEnter", KeyModifiers.None, "KP_Enter")]
    [InlineData("Backquote", KeyModifiers.Control, "CTRL+grave")]
    [InlineData("PageDown", KeyModifiers.None, "Page_Down")]
    [InlineData("MediaPlayPause", KeyModifiers.None, "XF86AudioPlay")]
    public void TriggersUseXkbKeysymNames(string code, KeyModifiers mods, string trigger) =>
        Assert.Equal(trigger, XdgShortcuts.Trigger(code, mods));

    [Fact]
    public void AKeyWithoutAKeysymHasNoPreferredTrigger()
    {
        Assert.Null(XdgShortcuts.Trigger("Fn", KeyModifiers.None));
        Assert.Null(XdgShortcuts.Trigger(null, KeyModifiers.None));
        Assert.Null(XdgShortcuts.Keysym("F25"));
    }

    [Fact]
    public void PushToTalkAndTargetsGetTheirSlotsAsIds()
    {
        var ptt = new GlobalKeyPlan.Registration(1, KeyCodes.VkSpace, KeyModifiers.Control | KeyModifiers.Shift,
            new GlobalKeyPlan.HotKeyAction.PushToTalk(), "Ctrl+Shift+Space", "ptt");
        Assert.Equal(new XdgShortcut("ptt", "Push to talk", "CTRL+SHIFT+space"), XdgShortcuts.For(ptt));

        var target = new GlobalKeyPlan.Registration(103, 0x63, KeyModifiers.None, new GlobalKeyPlan.HotKeyAction.Binding("Numpad3"), "Num 3",
            "target-3");
        Assert.Equal(new XdgShortcut("target-3", "Talk to voice target (Num 3)", "KP_3"), XdgShortcuts.For(target));
    }
}

public class HeldShortcutsTests
{
    private static readonly GlobalKeyPlan.Registration Ptt = new(1, KeyCodes.VkF1 + 12, KeyModifiers.None,
        new GlobalKeyPlan.HotKeyAction.PushToTalk(), "F13", "ptt");

    private static readonly GlobalKeyPlan.Registration Target = new(102, 0x62, KeyModifiers.None,
        new GlobalKeyPlan.HotKeyAction.Binding("Numpad2"), "Num 2", "target-2");

    [Fact]
    public void ActivatedAndDeactivatedArePressAndReleaseOfThePlannedSlot()
    {
        var held = new HeldShortcuts();
        Assert.Empty(held.SetPlan([Ptt, Target]));
        Assert.Same(Ptt, held.Press("ptt"));
        Assert.Null(held.Press("ptt")); // held already: once per press
        Assert.Null(held.Press("target-9")); // not planned
        Assert.Same(Ptt, held.Release("ptt"));
        Assert.Null(held.Release("ptt"));
    }

    [Fact]
    public void ANewPlanLetsGoOfTheKeysItDropped()
    {
        var held = new HeldShortcuts();
        held.SetPlan([Ptt, Target]);
        held.Press("ptt");
        held.Press("target-2");
        Assert.Equal([Target], held.SetPlan([Ptt]));
        Assert.Null(held.Release("target-2"));
        Assert.Same(Ptt, held.Release("ptt"));
    }
}

public class LauncherEntryTests
{
    [Fact]
    public void ThePathIsLibunitysDjbHashOfTheDesktopId()
    {
        // djb2("a.desktop") computed by hand: h = h*33 + c from 5381.
        uint h = 5381;
        foreach (var c in "a.desktop") h = unchecked(h * 33 + c);
        Assert.Equal($"/com/canonical/unity/launcherentry/{h}", LauncherEntryBadge.PathFor("a.desktop"));
        Assert.StartsWith("/com/canonical/unity/launcherentry/", LauncherEntryBadge.PathFor(LauncherEntryBadge.DefaultDesktopId));
    }
}

public class PixbufFormatNameTests
{
    [Theory]
    [InlineData("png", "PNG")]
    [InlineData("jpeg", "JPEG")]
    [InlineData("webp", "WebP")]
    [InlineData("heif", "HEIC")]
    [InlineData("qoi", "QOI")]
    [InlineData(null, "image")]
    public void NamesMatchTheWindowsReadout(string? gdk, string name) => Assert.Equal(name, PixbufImageCodec.FormatName(gdk));
}

public class BlobCacheDirectoryTests
{
    [Fact]
    public void TheBlobCacheIsUnderXdgCacheHome()
    {
        Assert.True(Path.IsPathRooted(LinuxDesktopServices.CacheHome));
        var expected = Environment.GetEnvironmentVariable("XDG_CACHE_HOME") is { Length: > 0 } x && Path.IsPathRooted(x)
            ? x
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache");
        Assert.Equal(Path.Combine(expected, "mumble-neo", "blobs"), LinuxDesktopServices.BlobCacheDirectory);
    }
}

public class ChatNotificationsTests
{
    private sealed class Sink : INotificationSink
    {
        public readonly List<DesktopNotification> Sent = [];
        public readonly List<string> Withdrawn = [];
        public bool Works = true;

        public bool Send(DesktopNotification n)
        {
            if (Works) Sent.Add(n);
            return Works;
        }

        public void Withdraw(string id) => Withdrawn.Add(id);
    }

    [Fact]
    public void ADirectMessageOpensItsConversationFromTheNotificationAndItsButton()
    {
        var sink = new Sink();
        var opened = new List<Conversation>();
        var chat = new ChatNotifications(sink, opened.Add);
        Assert.True(chat.Post(new NoticeText("alice", "Direct message", "hi there"), Conversation.Direct("k1"), 42));

        var n = Assert.Single(sink.Sent);
        Assert.Equal("chat-42", n.Id);
        Assert.Equal("alice", n.Title);
        Assert.Equal("Direct message\nhi there", n.Body);
        Assert.Equal("app.open-conversation", n.DefaultAction);
        Assert.Equal("direct:k1", n.DefaultTarget);
        Assert.Equal(NotificationPriority.High, n.Priority);
        Assert.Equal("im.received", n.Category);
        var button = Assert.Single(n.Buttons);
        Assert.Equal(("Open", "app.open-conversation", "direct:k1"), (button.Label, button.Action, button.Target));

        Assert.True(chat.Activate(n.DefaultAction, n.DefaultTarget));
        Assert.True(chat.Activate("open-conversation", "room"));
        Assert.Equal([Conversation.Direct("k1"), Conversation.Room], opened);
    }

    [Fact]
    public void UnknownActionsAndTargetsAreNotOurs()
    {
        var opened = new List<Conversation>();
        var chat = new ChatNotifications(new Sink(), opened.Add);
        Assert.False(chat.Activate("app.quit", "room"));
        Assert.False(chat.Activate("app.open-conversation", "direct:"));
        Assert.False(chat.Activate("app.open-conversation", null));
        Assert.Empty(opened);
    }

    [Fact]
    public void AMentionIsNormalPriorityAndAFailedSendIsFalse()
    {
        var sink = new Sink();
        var chat = new ChatNotifications(sink, _ => { });
        Assert.True(chat.Post(new NoticeText("bob", "Mentioned you in Lobby", "@me look"), Conversation.Room, 7));
        Assert.Equal(NotificationPriority.Normal, sink.Sent[0].Priority);
        Assert.Equal("room", sink.Sent[0].DefaultTarget);

        sink.Works = false;
        Assert.False(chat.Post(new NoticeText("bob", "Mentioned you in Lobby", "again"), Conversation.Room, 8));

        chat.WithdrawAll();
        Assert.Equal(["chat-7"], sink.Withdrawn);
    }
}
