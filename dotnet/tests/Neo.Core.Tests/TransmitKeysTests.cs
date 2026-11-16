// A port of macos/Tests/NeoKitTests/TransmitKeysTests.swift (web
// hotkeys.test.ts, plus the global voice-target keys and the loopback test),
// with the global key plan on virtual keys and the Windows key-code table.

using Neo.Core;
using M = Neo.Core.KeyModifiers;

namespace Neo.Core.Tests;

/// <summary>
/// What the controller sent, as the web test records it: one entry per
/// change of (pttDown, target).
/// </summary>
internal sealed class KeysRig
{
    public List<string> Sent { get; } = [];
    public int Mutes;
    public int Deafs;
    public bool Enabled = true;
    public bool GlobalEnabled = true;
    public TransmitKeys Keys { get; }

    public KeysRig(TransmitKeys.Config? config = null)
    {
        var actions = new TransmitKeys.Actions(
            d => Sent.Add($"ptt {(d ? 1 : 0)}"),
            t => Sent.Add($"target {t}"),
            () => Mutes++,
            () => Deafs++,
            () => Enabled,
            () => GlobalEnabled);
        Keys = new TransmitKeys(actions, config ?? new TransmitKeys.Config(MicMode.Ptt, "Space"));
    }

    public string State => $"ptt {(Keys.PttDown ? 1 : 0)} target {Keys.Target}";

    public static TransmitKeys.Config Cfg(MicMode mode = MicMode.Ptt, params (uint Id, string Key)[] bindings) =>
        new(mode, "Space", bindings.Select(b => new TransmitKeys.Binding(b.Id, b.Key)).ToValueList());
}

public class TransmitKeysTests
{
    [Fact]
    public void PushToTalkHoldsWhileDownIgnoringRepeat()
    {
        var r = new KeysRig();
        Assert.True(r.Keys.KeyDown("Space"));
        Assert.True(r.Keys.KeyDown("Space", isRepeat: true));
        Assert.True(r.Keys.KeyUp("Space"));
        Assert.Equal(["ptt 1", "ptt 0"], r.Sent);
    }

    [Fact]
    public void PttKeyDoesNothingInVoiceActivity()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Vad));
        Assert.False(r.Keys.KeyDown("Space"));
        Assert.Empty(r.Sent);
    }

    [Fact]
    public void MAndDToggleButNotWithModifiersOrWhileTyping()
    {
        var r = new KeysRig();
        r.Keys.KeyDown("KeyM", "m");
        r.Keys.KeyDown("KeyD", "d");
        r.Keys.KeyDown("KeyM", "m", M.Control);
        r.Keys.KeyDown("KeyM", "m", M.Win);
        r.Keys.KeyDown("KeyM", "m", typing: true);
        r.Keys.KeyDown("KeyD", "d", isRepeat: true);
        // Shift-M is still M; the layout's letter decides (AZERTY's M key reports ",").
        r.Keys.KeyDown("Semicolon", "M", M.Shift);
        r.Keys.KeyDown("KeyM", ",");
        Assert.Equal(2, r.Mutes);
        Assert.Equal(1, r.Deafs);
    }

    [Fact]
    public void IgnoresKeysWhileTypingSoSpaceStillTypes()
    {
        var r = new KeysRig();
        Assert.False(r.Keys.KeyDown("Space", typing: true));
        Assert.Empty(r.Sent);
    }

    [Fact]
    public void ReleasesAKeyHeldBeforeFocusMovedIntoAField()
    {
        var r = new KeysRig();
        r.Keys.KeyDown("Space");
        r.Keys.KeyUp("Space");
        Assert.Equal("ptt 0", r.Sent[^1]);
    }

    [Fact]
    public void BindingsTransmitToTheirTargetInAnyModeLatestWins()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Vad, (3, "KeyF"), (7, "KeyG")));
        r.Keys.KeyDown("KeyF");
        r.Keys.KeyDown("KeyG");
        r.Keys.KeyUp("KeyG");
        r.Keys.KeyUp("KeyF");
        Assert.Equal(["target 3", "ptt 1", "target 7", "target 3", "target 0", "ptt 0"], r.Sent);
    }

    [Fact]
    public void ReleasingABindingWhilePttHeldFallsBackToNormalTalk()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Ptt, (2, "KeyF")));
        r.Keys.KeyDown("Space");
        r.Keys.KeyDown("KeyF");
        r.Keys.KeyUp("KeyF");
        Assert.Equal(["ptt 1", "target 2", "target 0"], r.Sent);
        Assert.Equal("ptt 1 target 0", r.State);
    }

    [Fact]
    public void ABindingOnMTakesPrecedenceOverMute()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Ptt, (1, "KeyM")));
        r.Keys.KeyDown("KeyM", "m");
        Assert.Equal(0, r.Mutes);
        Assert.Equal(["target 1", "ptt 1"], r.Sent);
    }

    [Fact]
    public void ReleaseAllLetsGoOfEverythingOnce()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Ptt, (4, "KeyF")));
        r.Keys.KeyDown("Space");
        r.Keys.KeyDown("KeyF");
        r.Keys.ReleaseAll();
        r.Keys.ReleaseAll();
        Assert.Equal(["ptt 1", "target 4", "target 0", "ptt 0"], r.Sent);
        Assert.Equal("ptt 0 target 0", r.State);
    }

    [Fact]
    public void ReconfiguringDropsKeysThatStoppedBeingTransmitKeys()
    {
        var r = new KeysRig();
        r.Keys.KeyDown("Space");
        r.Keys.Configure(KeysRig.Cfg(MicMode.Vad));
        Assert.Equal("ptt 0", r.Sent[^1]);
    }

    [Fact]
    public void NothingWhileDisabled()
    {
        var r = new KeysRig { Enabled = false };
        r.Keys.KeyDown("Space");
        r.Keys.KeyDown("KeyM", "m");
        Assert.Empty(r.Sent);
        Assert.Equal(0, r.Mutes);
    }

    [Fact]
    public void TheGlobalKeyAndTheWindowKeyTogetherOpenTheMicOnce()
    {
        var r = new KeysRig();
        r.Keys.PushToTalk(true);
        r.Keys.KeyDown("Space");
        r.Keys.PushToTalk(true);
        r.Keys.KeyUp("Space");
        Assert.Equal(["ptt 1"], r.Sent);
        r.Keys.PushToTalk(false);
        r.Keys.PushToTalk(false);
        Assert.Equal(["ptt 1", "ptt 0"], r.Sent);
    }

    [Fact]
    public void LosingFocusReleasesTheWindowKeysNotTheGlobalOnes()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Ptt, (5, "F13")));
        r.Keys.PushToTalk(true);
        r.Keys.KeyDown("Space");
        r.Keys.ReleaseKeys();
        Assert.Equal("ptt 1 target 0", r.State);
        r.Keys.GlobalBinding("F13", true);
        r.Keys.ReleaseKeys();
        Assert.Equal("ptt 1 target 5", r.State);
        r.Keys.ReleaseAll();
        Assert.Equal("ptt 0 target 0", r.State);
    }

    [Fact]
    public void TheGlobalKeyIgnoredInVadNotStuckAcrossModeChangeGatedByGlobalEnabled()
    {
        var vad = new KeysRig(KeysRig.Cfg(MicMode.Vad));
        vad.Keys.PushToTalk(true);
        Assert.Empty(vad.Sent);

        var r = new KeysRig();
        r.Keys.PushToTalk(true);
        r.Keys.Configure(KeysRig.Cfg(MicMode.Vad));
        r.Keys.Configure(KeysRig.Cfg(MicMode.Ptt));
        Assert.Equal(["ptt 1", "ptt 0"], r.Sent);

        // A dialog in the window (enabled false) does not stop it; a disconnect does.
        var g = new KeysRig(KeysRig.Cfg(MicMode.PttMute)) { Enabled = false };
        g.Keys.PushToTalk(true);
        g.Keys.PushToTalk(false);
        g.GlobalEnabled = false;
        g.Keys.PushToTalk(true);
        Assert.Equal(["ptt 1", "ptt 0"], g.Sent);
    }

    [Fact]
    public void GlobalVoiceTargetKeysHoldTheirTarget()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Vad, (2, "F14"), (3, "F15")));
        r.Keys.GlobalBinding("F14", true);
        r.Keys.GlobalBinding("F14", true); // a repeat
        r.Keys.GlobalBinding("F15", true);
        r.Keys.GlobalBinding("F15", false);
        r.Keys.KeyUp("F14"); // a window key-up does not release a global hold
        Assert.Equal("ptt 1 target 2", r.State);
        r.Keys.GlobalBinding("F14", false);
        r.Keys.GlobalBinding("F16", true); // not a binding
        Assert.Equal(["target 2", "ptt 1", "target 3", "target 2", "target 0", "ptt 0"], r.Sent);
        r.GlobalEnabled = false;
        r.Keys.GlobalBinding("F14", true);
        Assert.Equal("ptt 0 target 0", r.State);
    }

    [Fact]
    public void LoopbackTestHoldsTarget31AndABindingStillWins()
    {
        var r = new KeysRig(KeysRig.Cfg(MicMode.Vad, (2, "KeyF")));
        r.Keys.SetLoopback(true);
        Assert.Equal("ptt 1 target 31", r.State);
        r.Keys.KeyDown("KeyF");
        Assert.Equal("ptt 1 target 2", r.State);
        r.Keys.KeyUp("KeyF");
        Assert.Equal("ptt 1 target 31", r.State);
        r.Keys.SetLoopback(false);
        Assert.Equal("ptt 0 target 0", r.State);
        r.Keys.SetLoopback(true);
        r.Keys.ReleaseAll();
        Assert.False(r.Keys.Loopback);
    }

    [Fact]
    public void RecordingAKeySilencesEverything()
    {
        var r = new KeysRig();
        r.Keys.KeyDown("Space");
        r.Keys.Recording = true;
        Assert.Equal("ptt 0 target 0", r.State);
        Assert.False(r.Keys.KeyDown("Space"));
        r.Keys.PushToTalk(true);
        Assert.Equal("ptt 0 target 0", r.State);
        r.Keys.Recording = false;
        r.Keys.PushToTalk(true);
        Assert.Equal("ptt 1 target 0", r.State);
    }

    [Fact]
    public void ConfigFromSettingsKeepsOnlyBoundTargets()
    {
        var s = new Settings
        {
            MicMode = MicMode.PttMute,
            PttKey = "ShiftLeft",
            VoiceTargets = [new VoiceTargetBinding(1, "a", "F13"), new VoiceTargetBinding(2, "b")],
        };
        Assert.Equal(new TransmitKeys.Config(MicMode.PttMute, "ShiftLeft", [new TransmitKeys.Binding(1, "F13")]), TransmitKeys.Config.From(s));
    }
}

public class GlobalKeyPlanTests
{
    [Fact]
    public void RegistersTheGlobalPttAndTheVoiceTargetKeysThatDoNotTypeText()
    {
        var s = new Settings
        {
            GlobalPttKey = "Control+Shift+Space",
            VoiceTargets =
            [
                new VoiceTargetBinding(1, "a", "F13"),
                new VoiceTargetBinding(2, "b", "KeyW"), // types text: window only
                new VoiceTargetBinding(3, "c", "ShiftRight"), // a modifier: window only
                new VoiceTargetBinding(4, "d", ""),
                new VoiceTargetBinding(5, "e", "ArrowUp"),
            ],
        };
        var (regs, errors) = GlobalKeyPlan.Wanted(s, false);
        Assert.Empty(errors);
        Assert.Equal([1u, 101u, 105u], regs.Select(r => r.Id));
        Assert.Equal(
            new GlobalKeyPlan.Registration(1, 0x20, M.Control | M.Shift, new GlobalKeyPlan.HotKeyAction.PushToTalk(), "Ctrl+Shift+Space", "ptt"),
            regs[0]);
        Assert.Equal(0x6u, regs[0].Win32Modifiers); // MOD_CONTROL | MOD_SHIFT
        Assert.Equal(
            new GlobalKeyPlan.Registration(101, 0x7C, M.None, new GlobalKeyPlan.HotKeyAction.Binding("F13"), "F13", "target-1"),
            regs[1]);
        Assert.Equal(new GlobalKeyPlan.HotKeyAction.Binding("ArrowUp"), regs[2].Action);
        Assert.Empty(GlobalKeyPlan.Wanted(s, true).Regs);
    }

    // Swift's aGlobalKeyAMacDoesNotHaveIsAnError: every key Electron names
    // has a virtual key, so the error a Windows plan can meet is a stored
    // accelerator it does not understand.
    [Fact]
    public void AGlobalKeyItDoesNotUnderstandIsAnError()
    {
        var (regs, errors) = GlobalKeyPlan.Wanted(new Settings { GlobalPttKey = "Hyper+A" }, false);
        Assert.Empty(regs);
        Assert.Contains("not a key the app understands", errors["ptt"]);
        Assert.Single(GlobalKeyPlan.Wanted(new Settings { GlobalPttKey = "F24" }, false).Regs);
    }
}

public class KeyCodesTests
{
    [Fact]
    public void MapsVirtualKeysToKeyboardEventCodesBothWays()
    {
        Assert.Equal("Space", KeyCodes.Code(0x20));
        Assert.Equal("KeyF", KeyCodes.Code(0x46));
        Assert.Equal("ShiftLeft", KeyCodes.Code(0xA0));
        Assert.Equal("ControlRight", KeyCodes.Code(0xA3));
        Assert.Equal("F13", KeyCodes.Code(0x7C));
        Assert.Equal("F24", KeyCodes.Code(0x87));
        Assert.Equal("Numpad5", KeyCodes.Code(0x65));
        Assert.Equal(0xC0, KeyCodes.Key("Backquote"));
        Assert.Null(KeyCodes.Key("F25"));
        foreach (var (k, c) in KeyCodes.CodeByKey) Assert.Equal(k, KeyCodes.Key(c));
        // Every code the table makes is one the settings accept as a key.
        foreach (var c in KeyCodes.CodeByKey.Values) Assert.True(SettingsCoercion.IsKeyCode(c), c);
    }

    // Windows only: what the extended-key flag tells apart.
    [Fact]
    public void TheExtendedFlagTellsKeysApart()
    {
        Assert.Equal("Enter", KeyCodes.Code(0x0D));
        Assert.Equal("NumpadEnter", KeyCodes.Code(0x0D, extended: true));
        Assert.Equal(0x0D, KeyCodes.Key("NumpadEnter"));
        Assert.Equal("ControlLeft", KeyCodes.Code(0x11));
        Assert.Equal("ControlRight", KeyCodes.Code(0x11, extended: true));
        Assert.Equal("AltRight", KeyCodes.Code(0x12, extended: true));
        // Num Lock off: the numpad's keys send navigation VKs, not extended.
        Assert.Equal("Numpad7", KeyCodes.Code(0x24));
        Assert.Equal("Home", KeyCodes.Code(0x24, extended: true));
        Assert.Equal("ArrowUp", KeyCodes.Code(0x26, extended: true));
        Assert.Null(KeyCodes.Code(0xFF));
    }

    [Fact]
    public void Labels()
    {
        Assert.Equal("F", KeyCodes.Label("KeyF"));
        Assert.Equal("7", KeyCodes.Label("Digit7"));
        Assert.Equal("Left Shift", KeyCodes.Label("ShiftLeft"));
        Assert.Equal("Right Alt", KeyCodes.Label("AltRight"));
        Assert.Equal("Left Win", KeyCodes.Label("MetaLeft"));
        Assert.Equal("Right Ctrl", KeyCodes.Label("ControlRight"));
        Assert.Equal("←", KeyCodes.Label("ArrowLeft"));
        Assert.Equal("Num 5", KeyCodes.Label("Numpad5"));
        Assert.Equal("Num +", KeyCodes.Label("NumpadAdd"));
        Assert.Equal("F13", KeyCodes.Label("F13"));
        Assert.Equal("Space", KeyCodes.Label("Space"));
        Assert.Equal("none", KeyCodes.Label(""));
    }

    // Swift's carbonModifierMask, as RegisterHotKey's MOD_* mask.
    [Fact]
    public void Win32ModifierMask()
    {
        Assert.Equal(0xCu, (M.Win | M.Shift).Win32Mask());
        Assert.Equal(0x3u, (M.Control | M.Alt).Win32Mask());
        Assert.Equal(0u, M.CapsLock.Win32Mask());
    }
}
