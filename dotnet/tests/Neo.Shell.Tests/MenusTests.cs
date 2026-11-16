// Ports of macos/Tests/NeoUITests/MenusTests.swift: the permission filter of
// the context menus and the title bar's Server and Whisper menus, and the
// join code.

using Neo.Core;

namespace Neo.Shell.Tests;

internal static class W
{
    /// <summary>The fake world, synced as "Zed", with root permissions root.</summary>
    public static AppState World(uint root = Perm.All, Func<AppState, AppState>? edit = null)
    {
        var s = Reducer.Reduce(new AppState(), new AppAction.Event(new ServerEvent.Sync(new SyncSnapshot(
            1, "", root, FakeEngine.Config, FakeEngine.Channels(), FakeEngine.Users("Zed"), 1))));
        return edit is null ? s : edit(s);
    }

    public static AppState WithUser(this AppState s, uint session, Func<User, User> edit) =>
        s with { Users = s.Users.SetItem(session, edit(s.Users[session])) };

    public static MenuEntry? Entry(List<MenuEntry> entries, string label) => entries.FirstOrDefault(e => e.Label == label);
}

public class MenusTests
{
    private static MenuEntry? E(List<MenuEntry> m, string label) => W.Entry(m, label);

    [Fact]
    public void ChannelMenuForAnAdmin()
    {
        var m = Menus.Channel(W.World(), 2);
        Assert.False(E(m, "Join channel")!.Disabled);
        Assert.Equal(new MenuAction.JoinChannel(2), E(m, "Join channel")!.Action);
        Assert.False(E(m, "Edit channel…")!.Disabled);
        Assert.True(E(m, "Remove channel")!.Danger);
        Assert.Equal(new MenuAction.Command(new ClientCommand.ChannelRemove(2)), E(m, "Remove channel")!.Action);
        Assert.Null(E(m, "Server info…")); // only on the root
    }

    [Fact]
    public void ChannelMenuWithDefaultPermissions()
    {
        var m = Menus.Channel(W.World(Perm.Defaults), 2);
        Assert.True(E(m, "Edit channel…")!.Disabled);
        Assert.True(E(m, "Access control…")!.Disabled);
        Assert.True(E(m, "Link channels…")!.Disabled);
        Assert.True(E(m, "Remove channel")!.Disabled);
        Assert.False(E(m, "Create subchannel…")!.Disabled); // MakeTempChannel is a default
        Assert.False(E(m, "Listen to channel")!.Disabled);
    }

    [Fact]
    public void ChannelYouAreInAndOnesYouCannotEnter()
    {
        var s = W.World();
        Assert.True(E(Menus.Channel(s, 1), "You are here")!.Disabled);
        Assert.True(E(Menus.Channel(s, 1), "Listen to channel")!.Disabled);
        Assert.True(E(Menus.Channel(s, 5), "Join channel")!.Disabled); // canEnter false
        var listening = W.World(edit: x => x.WithUser(1, u => u with { Listening = new uint[] { 4 } }));
        Assert.Equal(new MenuAction.ToggleListening(4), E(Menus.Channel(listening, 4), "Stop listening")!.Action);
    }

    [Fact]
    public void RootMenuListsTheServerItemsByPermission()
    {
        var admin = Menus.Channel(W.World(), 0);
        Assert.NotNull(E(admin, "Server info…"));
        Assert.NotNull(E(admin, "Registered users…"));
        Assert.NotNull(E(admin, "Ban list…"));
        Assert.Null(E(admin, "Remove channel"));
        var guest = Menus.Channel(W.World(Perm.Defaults), 0);
        Assert.NotNull(E(guest, "Server info…"));
        Assert.Null(E(guest, "Registered users…"));
        Assert.Null(E(guest, "Ban list…"));
    }

    [Fact]
    public void UserMenuForAnotherUser()
    {
        var admin = Menus.User(W.World(), 2);
        Assert.False(E(admin, "Mute")!.Disabled);
        Assert.Equal(new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Session: 2, Mute: true))), E(admin, "Mute")!.Action);
        Assert.False(E(admin, "Kick…")!.Disabled);
        Assert.Equal(new MenuAction.OpenDialog(new DialogRoute.KickBan(2, true)), E(admin, "Ban…")!.Action);
        Assert.True(E(admin, "Register")!.Disabled); // Alice is registered
        Assert.NotNull(E(admin, "View comment…"));
        Assert.False(E(admin, "Reset comment")!.Disabled);
        Assert.True(E(admin, "Reset avatar")!.Disabled);
        Assert.Equal(new MenuAction.OpenDialog(new DialogRoute.LocalVolume(2)), E(admin, "Local volume…")!.Action);

        var guest = Menus.User(W.World(Perm.Defaults), 3);
        Assert.True(E(guest, "Mute")!.Disabled);
        Assert.True(E(guest, "Kick…")!.Disabled);
        Assert.True(E(guest, "Ban…")!.Disabled);
        Assert.True(E(guest, "Register")!.Disabled);
        Assert.Null(E(guest, "Reset comment")); // no ResetUserContent: left out
        Assert.Null(E(guest, "View comment…")); // Bob has no comment
        Assert.False(E(guest, "Send direct message")!.Disabled);
    }

    [Fact]
    public void ChannelPermissionsOverrideRootForChannelBits()
    {
        // MuteDeafen known as denied in Lobby, though root has everything.
        var s = W.World(edit: x => x with { Permissions = x.Permissions.SetItem(1, Perm.Defaults) });
        Assert.True(E(Menus.User(s, 2), "Mute")!.Disabled);  // Alice is in Lobby
        Assert.False(E(Menus.User(s, 4), "Mute")!.Disabled); // Carol is in Gaming (unknown: root)
        Assert.False(E(Menus.User(s, 2), "Kick…")!.Disabled); // root-only bits always come from root
    }

    [Fact]
    public void UserMenuForYourself()
    {
        var me = Menus.User(W.World(), 1);
        Assert.Equal(new MenuAction.OpenDialog(new DialogRoute.Comment(null)), E(me, "Edit comment…")!.Action);
        Assert.False(E(me, "Register")!.Disabled);
        Assert.Equal(new MenuAction.Command(new ClientCommand.Register()), E(me, "Register")!.Action);
        Assert.Null(E(me, "Kick…"));
        Assert.Null(E(me, "Suppress")); // only offered when it applies
        Assert.Null(E(me, "Start recording")); // the server does not allow recording
        var recording = W.World(edit: x => (x with { Config = x.Config! with { AllowRecording = true } }).WithUser(1, u => u with { Suppress = true }));
        Assert.NotNull(E(Menus.User(recording, 1), "Start recording"));
        Assert.NotNull(E(Menus.User(recording, 1), "Unsuppress"));
        Assert.True(E(Menus.User(W.World(Perm.Defaults), 1), "Register")!.Disabled);
    }

    [Fact]
    public void TitleBarMenus()
    {
        var server = Menus.ServerMenu(W.World(), "voice.example:8443");
        Assert.Equal("voice.example:8443", E(server, "Disconnect")!.Hint);
        Assert.Equal(new MenuAction.Disconnect(), E(server, "Disconnect")!.Action);
        Assert.Equal(new MenuAction.OpenDialog(new DialogRoute.Encryption()), E(server, "Encryption details…")!.Action);
        Assert.Null(E(Menus.ServerMenu(W.World(Perm.Defaults), ""), "Ban list…"));

        var bindings = new[]
        {
            new VoiceTargetBinding(2, "Team", "KeyV", new[] { new StoredVoiceTarget(Fingerprints: new[] { new string('a', 64) }) }),
            new VoiceTargetBinding(5, "", Targets: new[] { new StoredVoiceTarget(CurrentChannel: true) }),
        };
        var w = Menus.WhisperMenu(W.World(), bindings, 2, 3);
        Assert.Equal(MenuKind.Note, w[0].Kind);
        Assert.Equal((MenuKind.Radio, false), (E(w, "Your channel")!.Kind, E(w, "Your channel")!.Checked));
        Assert.Equal((MenuKind.Radio, true), (E(w, "Team")!.Kind, E(w, "Team")!.Checked));
        Assert.Equal("people · V", E(w, "Team")!.Hint);
        Assert.Equal("shout", E(w, "Target 5")!.Hint);
        Assert.Equal(new MenuAction.WhisperTo(3), E(w, "Whisper to Bob")!.Action);
        Assert.Null(E(Menus.WhisperMenu(W.World(), [], 0, 1), "Whisper to Zed"));
        Assert.Equal("Whisper", Menus.WhisperLabel(null));
        Assert.Equal("Whisper: Team", Menus.WhisperLabel(bindings[0]));
        Assert.Equal("Whisper: target 5", Menus.WhisperLabel(bindings[1]));
    }

    // The whole menus, in order, as macos/Sources/NeoUI/Menus.swift builds
    // them ("-" a separator, "!" disabled, "*" danger): parity of order and
    // of every entry's state, for an admin and for default permissions.
    private static List<string> Shape(List<MenuEntry> m) => m.Select(e =>
        e.Kind == MenuKind.Separator ? "-" : (e.Disabled ? "!" : "") + (e.Danger ? "*" : "") + e.Label).ToList();

    [Fact]
    public void AnotherUsersMenuInFullAsAdminAndAsGuest()
    {
        Assert.Equal(
        [
            "Send direct message", "Local volume…", "-", "Mute", "Deafen", "Suppress", "Priority speaker", "-",
            "!Register", "Information…", "View comment…", "Reset comment", "!Reset avatar", "-", "*Kick…", "*Ban…",
        ], Shape(Menus.User(W.World(), 2)));
        // Default permissions: no MuteDeafen, Register, Kick, Ban or ResetUserContent (the reset entries are left out).
        Assert.Equal(
        [
            "Send direct message", "Local volume…", "-", "!Mute", "!Deafen", "!Suppress", "!Priority speaker", "-",
            "!Register", "Information…", "View comment…", "-", "!*Kick…", "!*Ban…",
        ], Shape(Menus.User(W.World(Perm.Defaults), 2)));
        // Bob is self-muted, unregistered and without a comment: an admin may register him.
        Assert.Equal(
        [
            "Send direct message", "Local volume…", "-", "Mute", "Deafen", "Suppress", "Priority speaker", "-",
            "Register", "Information…", "!Reset comment", "!Reset avatar", "-", "*Kick…", "*Ban…",
        ], Shape(Menus.User(W.World(), 3)));
        Assert.Equal(new MenuAction.Command(new ClientCommand.Register(3)), E(Menus.User(W.World(), 3), "Register")!.Action);
    }

    [Fact]
    public void YourOwnMenuInFull()
    {
        Assert.Equal(
        [
            "Edit comment…", "Change avatar…", "Register", "Identity and linked devices…", "-", "Priority speaker", "Information…",
        ], Shape(Menus.User(W.World(), 1)));
        Assert.Equal(
        [
            "Edit comment…", "Change avatar…", "!Register", "Identity and linked devices…", "-", "!Priority speaker", "Information…",
        ], Shape(Menus.User(W.World(Perm.Defaults), 1)));
        // Registered: the entry says so and is disabled.
        var registered = W.World(edit: x => x.WithUser(1, u => u with { UserId = 9 }));
        Assert.True(E(Menus.User(registered, 1), "Registered")!.Disabled);
        Assert.Equal(new MenuAction.OpenDialog(new DialogRoute.Identity()), E(Menus.User(registered, 1), "Identity and linked devices…")!.Action);
        // SelfRegister alone lets you register yourself (not others).
        var self = W.World(Perm.Defaults | Perm.SelfRegister);
        Assert.False(E(Menus.User(self, 1), "Register")!.Disabled);
        Assert.True(E(Menus.User(self, 3), "Register")!.Disabled);
    }

    [Fact]
    public void ChannelMenusInFull()
    {
        Assert.Equal(
        [
            "Join channel", "Listen to channel", "-", "Create subchannel…", "Edit channel…", "Link channels…", "Access control…", "-",
            "*Remove channel",
        ], Shape(Menus.Channel(W.World(), 2)));
        Assert.Equal(
        [
            "Join channel", "Listen to channel", "-", "Create subchannel…", "Edit channel…", "Link channels…", "Access control…", "-",
            "Server info…", "Registered users…", "Ban list…",
        ], Shape(Menus.Channel(W.World(), 0)));
        Assert.Equal(
        [
            "Join channel", "Listen to channel", "-", "Create subchannel…", "!Edit channel…", "!Link channels…", "!Access control…", "-",
            "Server info…",
        ], Shape(Menus.Channel(W.World(Perm.Defaults), 0)));
    }

    [Fact]
    public void ServerMenuInFull()
    {
        Assert.Equal(
        [
            "Server info…", "Registered users…", "Ban list…", "-", "Identity and linked devices…", "Encryption details…",
            "Edit comment…", "Change avatar…", "-", "Disconnect",
        ], Shape(Menus.ServerMenu(W.World(), "a:1")));
        Assert.Equal(
        [
            "Server info…", "-", "Identity and linked devices…", "Encryption details…", "Edit comment…", "Change avatar…", "-", "Disconnect",
        ], Shape(Menus.ServerMenu(W.World(Perm.Defaults), "")));
    }

    [Fact]
    public void LaterMilestoneDialogsAreSeams()
    {
        Assert.NotNull(Menus.LaterMilestone(new DialogRoute.BanList()));
        Assert.NotNull(Menus.LaterMilestone(new DialogRoute.ChannelEdit(null, 1)));
        Assert.Null(Menus.LaterMilestone(new DialogRoute.ServerInfo()));
        Assert.Null(Menus.LaterMilestone(new DialogRoute.VoiceTargets()));
        Assert.Contains("Linux app", Menus.LaterMilestone(new DialogRoute.BanList(), "Linux app"));
        Assert.Contains("Windows app", Menus.LaterMilestone(new DialogRoute.BanList()));
    }

    [Fact]
    public void JoinCodeTellsALinkCodeFromAnAdminToken()
    {
        Assert.Null(JoinCode.Classify(""));
        Assert.Null(JoinCode.Classify("   "));
        Assert.Equal(new JoinCode.LinkCode("ABCDE-FGHJK"), JoinCode.Classify("ABCDE-FGHJK"));
        Assert.Equal(new JoinCode.LinkCode("abcde fghjk"), JoinCode.Classify(" abcde fghjk "));
        Assert.Equal(new JoinCode.AdminToken("ABCDE-FGHJ1"), JoinCode.Classify("ABCDE-FGHJ1")); // 1 is not in the alphabet
        Assert.Equal(new JoinCode.AdminToken("0123456789abcdef0123456789abcdef0123"), JoinCode.Classify("0123456789abcdef0123456789abcdef0123"));
    }
}
