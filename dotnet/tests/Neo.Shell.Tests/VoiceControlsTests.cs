// The voice controls' logic: KeyRouter (in-window keys, the global plan and
// its errors, TransmitKeys bound to AppModel) and the tray's state and menu,
// on FakeEngine with a manual clock.

using Neo.Core;

namespace Neo.Shell.Tests;

public class VoiceControlsTests
{
    private sealed class Rig
    {
        public readonly ManualScheduler Clock = new();
        public readonly FakeEngine Engine;
        public readonly MemoryBlobStorage Storage = new();
        public readonly AppModel Model;
        public readonly KeyRouter Router;

        public Rig(bool connect = true, MicMode mode = MicMode.Ptt)
        {
            Engine = new FakeEngine(new FakeEngineOptions { Script = false }, Clock);
            Model = new AppModel(Engine, new SettingsStore(Storage), new RecentServers(Storage), Storage, timers: Clock);
            Model.Settings.Update(s => s with { MicMode = mode, PttKey = "Space" });
            Router = new KeyRouter(Model);
            if (!connect) return;
            Model.Join(new ConnectOptions("a:1", "Zed"));
            Clock.Advance(1000);
        }

        public bool Ptt => Engine.Transmit.PttDown == true;
        public uint Target => Engine.Transmit.Target ?? 0;
        public User Me => Model.SelfUser!;
    }

    private sealed class FakeHook : IGlobalKeySource
    {
        public IReadOnlyList<GlobalKeyPlan.Registration> Plan = [];
        public int Plans;
        public event Action<GlobalKeyPlan.Registration>? KeyDown;
        public event Action<GlobalKeyPlan.Registration>? KeyUp;

        public void SetPlan(IReadOnlyList<GlobalKeyPlan.Registration> plan)
        {
            Plan = plan;
            Plans++;
        }

        public void Press(string slot, bool down)
        {
            var r = Plan.First(p => p.Slot == slot);
            if (down) KeyDown?.Invoke(r);
            else KeyUp?.Invoke(r);
        }
    }

    [Fact]
    public void WindowPushToTalkHoldsTheGateAndTypingIsLeftAlone()
    {
        var r = new Rig();
        Assert.True(r.Router.WindowKeyDown("Space"));
        Assert.True(r.Ptt);
        Assert.True(r.Router.Keys.PttDown);
        Assert.True(r.Router.WindowKeyUp("Space"));
        Assert.False(r.Ptt);
        // In a text box the key types.
        Assert.False(r.Router.WindowKeyDown("Space", typing: true));
        Assert.False(r.Ptt);
    }

    [Fact]
    public void DeactivatingTheWindowLetsGoOfItsKeysButNotTheGlobalOnes()
    {
        var r = new Rig();
        var hook = new FakeHook();
        r.Model.Settings.Update(s => s with { GlobalPttKey = "F13" });
        r.Router.AttachGlobal(hook);
        r.Router.WindowKeyDown("Space");
        r.Router.WindowDeactivated();
        Assert.False(r.Ptt);
        hook.Press("ptt", true);
        Assert.True(r.Ptt);
        r.Router.WindowDeactivated();
        Assert.True(r.Ptt);
        hook.Press("ptt", false);
        Assert.False(r.Ptt);
    }

    [Fact]
    public void MAndDToggleMuteAndDeafenWithTheMacSemantics()
    {
        var r = new Rig();
        Assert.True(r.Router.WindowKeyDown("KeyM"));
        Assert.True(r.Me.SelfMute);
        Assert.True(r.Router.WindowKeyDown("KeyD"));
        Assert.True(r.Me.SelfDeaf && r.Me.SelfMute);
        // Undeafen unmutes too.
        Assert.True(r.Router.WindowKeyDown("KeyD"));
        Assert.False(r.Me.SelfDeaf || r.Me.SelfMute);
        // Not while typing, not with Ctrl alone.
        Assert.False(r.Router.WindowKeyDown("KeyM", typing: true));
        Assert.False(r.Router.WindowKeyDown("KeyM", KeyModifiers.Control));
        Assert.False(r.Me.SelfMute);
        // Ctrl+Shift+M works while typing (the Mac's ⇧⌘M).
        Assert.True(r.Router.WindowKeyDown("KeyM", KeyModifiers.Control | KeyModifiers.Shift, typing: true));
        Assert.True(r.Me.SelfMute);
        Assert.True(r.Router.WindowKeyDown("KeyD", KeyModifiers.Control | KeyModifiers.Shift));
        Assert.True(r.Me.SelfDeaf);
    }

    [Fact]
    public void NothingWhileDisconnectedOrADialogIsOpen()
    {
        var r = new Rig(connect: false);
        Assert.False(r.Router.WindowKeyDown("Space"));
        Assert.False(r.Router.WindowKeyDown("KeyM"));
        var c = new Rig();
        c.Model.OpenDialog(new DialogRoute.ServerInfo());
        Assert.False(c.Router.WindowKeyDown("Space"));
        Assert.False(c.Ptt);
    }

    [Fact]
    public void ADisconnectReleasesEverything()
    {
        var r = new Rig();
        var hook = new FakeHook();
        r.Model.Settings.Update(s => s with { GlobalPttKey = "F13" });
        r.Router.AttachGlobal(hook);
        hook.Press("ptt", true);
        r.Router.WindowKeyDown("Space");
        Assert.True(r.Ptt);
        r.Model.Disconnect();
        r.Clock.Advance(100);
        Assert.False(r.Router.Keys.PttDown);
        Assert.False(r.Ptt);
    }

    [Fact]
    public void VoiceTargetKeysWhisperWhileHeldInAnyMode()
    {
        var r = new Rig(mode: MicMode.Vad);
        r.Model.Settings.Update(s => s with
        {
            VoiceTargets = [new VoiceTargetBinding(1, "A", "F5", [new StoredVoiceTarget(Channel: 0)]), new VoiceTargetBinding(2, "B", "KeyG", [new StoredVoiceTarget(Channel: 0)])],
        });
        var hook = new FakeHook();
        r.Router.AttachGlobal(hook);
        // F5 types no text: global; G types: window only.
        Assert.Equal(["target-1"], hook.Plan.Select(p => p.Slot));
        hook.Press("target-1", true);
        Assert.Equal(1u, r.Target);
        Assert.True(r.Ptt);
        Assert.True(r.Router.WindowKeyDown("KeyG"));
        Assert.Equal(2u, r.Target);
        r.Router.WindowKeyUp("KeyG");
        Assert.Equal(1u, r.Target);
        hook.Press("target-1", false);
        Assert.Equal(0u, r.Target);
        Assert.False(r.Ptt);
    }

    [Fact]
    public void LoopbackGoesToTarget31AndAHeldTargetWinsMeanwhile()
    {
        var r = new Rig(mode: MicMode.Vad);
        r.Model.Settings.Update(s => s with { VoiceTargets = [new VoiceTargetBinding(1, "A", "F5", [new StoredVoiceTarget(Channel: 0)])] });
        r.Router.Keys.SetLoopback(true);
        Assert.Equal(31u, r.Target);
        Assert.Equal(31u, r.Model.TransmitTarget);
        r.Router.WindowKeyDown("F5");
        Assert.Equal(1u, r.Target);
        r.Router.WindowKeyUp("F5");
        Assert.Equal(31u, r.Target);
        r.Router.Keys.SetLoopback(false);
        Assert.Equal(0u, r.Target);
    }

    [Fact]
    public void ThePlanFollowsTheSettingsAndTheRecorder()
    {
        var r = new Rig();
        var hook = new FakeHook();
        r.Router.AttachGlobal(hook);
        Assert.Empty(hook.Plan);
        var changes = 0;
        r.Router.PlanChanged += () => changes++;
        r.Model.Settings.Update(s => s with { GlobalPttKey = "Ctrl+Shift+Space" });
        var reg = Assert.Single(hook.Plan);
        Assert.Equal(KeyModifiers.Control | KeyModifiers.Shift, reg.Modifiers);
        Assert.Equal(1, changes);
        // An unrelated change does not re-plan.
        var plans = hook.Plans;
        r.Model.Settings.Update(s => s with { DisplayName = "Other" });
        Assert.Equal(plans, hook.Plans);
        // The recorder listening: nothing is watched, so it can record one of ours.
        r.Router.Keys.Recording = true;
        Assert.Empty(hook.Plan);
        r.Router.Keys.Recording = false;
        Assert.Single(hook.Plan);
    }

    [Fact]
    public void WithoutAHookTheGlobalKeysSayWhy()
    {
        var r = new Rig();
        r.Model.Settings.Update(s => s with { GlobalPttKey = "F13" });
        r.Router.AttachGlobal(null, "the keyboard hook was refused (access denied)");
        Assert.Empty(r.Router.GlobalPlan);
        Assert.Contains("refused", r.Router.Keys.RegistrationErrors["ptt"]);
        Assert.Contains("F13", r.Router.Keys.RegistrationErrors["ptt"]);
        r.Router.AttachGlobal(new FakeHook());
        Assert.Empty(r.Router.Keys.RegistrationErrors);
    }

    [Fact]
    public void LetterOfCodes()
    {
        Assert.Equal("m", KeyRouter.LetterOf("KeyM"));
        Assert.Null(KeyRouter.LetterOf("Space"));
        Assert.Null(KeyRouter.LetterOf("F5"));
    }

    [Fact]
    public void TrayStatesTooltipAndMenu()
    {
        var off = new Rig(connect: false);
        Assert.Equal(TrayState.Offline, TrayModel.Of(off.Model));
        Assert.Equal("Mumble Neo: not connected", TrayModel.Tooltip(off.Model));
        var menuOff = TrayModel.Menu(off.Model, true);
        Assert.False(menuOff.First(i => i.Action == TrayAction.ToggleMute).Enabled);
        Assert.True(menuOff.First(i => i.Action == TrayAction.Quit).Enabled);
        // "Check for Updates…" only when the launch runs the updater, before the close-to-tray choice.
        Assert.DoesNotContain(menuOff, i => i.Action == TrayAction.CheckForUpdates);
        var withUpdates = TrayModel.Menu(off.Model, true, updates: true);
        var u = withUpdates.FindIndex(i => i.Action == TrayAction.CheckForUpdates);
        Assert.Equal("Check for Updates…", withUpdates[u].Label);
        Assert.Equal(TrayAction.ToggleCloseToTray, withUpdates[u + 1].Action);
        Assert.Equal(TrayAction.Quit, withUpdates[^1].Action);

        var r = new Rig();
        Assert.Equal(TrayState.Idle, TrayModel.Of(r.Model));
        Assert.Equal("Mumble Neo: connected (a:1)", TrayModel.Tooltip(r.Model));
        r.Model.SetSelfMute(true);
        Assert.Equal(TrayState.Muted, TrayModel.Of(r.Model));
        var menu = TrayModel.Menu(r.Model, false);
        Assert.Equal("Unmute", menu.First(i => i.Action == TrayAction.ToggleMute).Label);
        Assert.Equal(false, menu.First(i => i.Action == TrayAction.ToggleCloseToTray).Checked);
        Assert.Equal("Push to talk: hold Space", menu[1].Label);
        Assert.True(TrayModel.Perform(TrayAction.ToggleDeaf, r.Model));
        Assert.Equal(TrayState.Deafened, TrayModel.Of(r.Model));
        Assert.Equal("Undeafen", TrayModel.Menu(r.Model, true).First(i => i.Action == TrayAction.ToggleDeaf).Label);
        Assert.False(TrayModel.Perform(TrayAction.Quit, r.Model));
        Assert.Equal("tray-deafened", "tray-" + TrayModel.IconName(TrayState.Deafened));
    }

    [Fact]
    public void CloseToTrayIsKeptAndDefaultsOn()
    {
        var storage = new MemoryBlobStorage();
        var prefs = new DesktopPrefs(storage);
        Assert.True(prefs.CloseToTray);
        prefs.CloseToTray = false;
        Assert.False(new DesktopPrefs(storage).CloseToTray);
        storage.Set("mumble-neo:desktop", "not json"u8.ToArray());
        Assert.True(prefs.CloseToTray);
    }
}
