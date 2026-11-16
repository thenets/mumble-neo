using System.Collections.Concurrent;
using Neo.Core;
using Neo.Platform.Input;

namespace Neo.Platform.Tests;

public class GlobalKeyHookTests
{
    private const int VkF13 = 0x7C, VkSpace = 0x20, VkReturn = 0x0D, VkA = 0x41;

    private static GlobalKeyPlan.Registration Ptt(int vk, KeyModifiers mods = KeyModifiers.None) =>
        new(1, vk, mods, new GlobalKeyPlan.HotKeyAction.PushToTalk(), "ptt", "ptt");

    private static GlobalKeyPlan.Registration Target(uint id, string code) =>
        new(100 + id, KeyCodes.Key(code)!.Value, KeyModifiers.None, new GlobalKeyPlan.HotKeyAction.Binding(code), code, $"target-{id}");

    private static (GlobalKeyHook Hook, ConcurrentQueue<string> Log) Make()
    {
        var hook = new GlobalKeyHook();
        var log = new ConcurrentQueue<string>();
        hook.KeyDown += r => log.Enqueue($"down {r.Slot}");
        hook.KeyUp += r => log.Enqueue($"up {r.Slot}");
        return (hook, log);
    }

    [WindowsFact]
    public void DownOnceUpOnceIgnoringAutoRepeat()
    {
        var (hook, log) = Make();
        hook.SetPlan([Ptt(VkF13)]);
        hook.Inject(VkF13, true);
        hook.Inject(VkF13, true); // auto-repeat
        hook.Inject(VkF13, true);
        hook.Inject(VkF13, false);
        hook.Inject(VkF13, false); // a stray up
        Assert.Equal(["down ptt", "up ptt"], log);
    }

    [WindowsFact]
    public void ModifiersMustMatchExactlyButMayLetGoFirst()
    {
        var (hook, log) = Make();
        hook.SetPlan([Ptt(VkSpace, KeyModifiers.Control | KeyModifiers.Shift)]);
        hook.Inject(VkSpace, true); // no modifiers
        hook.Inject(VkSpace, false);
        hook.Inject(KeyCodes.VkLControl, true);
        hook.Inject(VkSpace, true); // Ctrl only
        hook.Inject(VkSpace, false);
        Assert.Empty(log);
        hook.Inject(KeyCodes.VkRShift, true);
        hook.Inject(VkSpace, true); // Ctrl+Shift
        hook.Inject(KeyCodes.VkLControl, false); // a modifier lets go while held: still down
        Assert.Equal(["down ptt"], log);
        hook.Inject(VkSpace, false);
        Assert.Equal(["down ptt", "up ptt"], log);
        hook.Inject(KeyCodes.VkLWin, true);
        hook.Inject(KeyCodes.VkLControl, true);
        hook.Inject(VkSpace, true); // Ctrl+Shift+Win: not exact
        Assert.Equal(2, log.Count);
    }

    [WindowsFact]
    public void TargetKeysTellTheNumpadEnterFromTheMainOne()
    {
        var (hook, log) = Make();
        hook.SetPlan([Target(1, "NumpadEnter"), Target(2, "F13")]);
        hook.Inject(VkReturn, true, extended: false); // the main Enter
        hook.Inject(VkReturn, false);
        Assert.Empty(log);
        hook.Inject(VkReturn, true, extended: true);
        hook.Inject(VkF13, true);
        hook.Inject(VkReturn, false, extended: true);
        hook.Inject(VkF13, false);
        Assert.Equal(["down target-1", "down target-2", "up target-1", "up target-2"], log);
    }

    [WindowsFact]
    public void ANewPlanReleasesKeysItDropped()
    {
        var (hook, log) = Make();
        var ptt = Ptt(VkF13);
        hook.SetPlan([ptt, Target(3, "KeyA")]);
        hook.Inject(VkF13, true);
        hook.Inject(VkA, true);
        hook.SetPlan([ptt]);
        Assert.Equal(["down ptt", "down target-3", "up target-3"], log);
        hook.Inject(VkA, false); // already released
        Assert.Equal(3, log.Count);
    }

    [WindowsFact]
    public void FollowsThePlanFromSettings()
    {
        var s = new Settings { GlobalPttKey = "Ctrl+F13" };
        var (regs, errors) = GlobalKeyPlan.Wanted(s, recording: false);
        Assert.Empty(errors);
        var (hook, log) = Make();
        hook.SetPlan(regs);
        hook.Inject(KeyCodes.VkRControl, true);
        hook.Inject(VkF13, true);
        hook.Inject(VkF13, false);
        Assert.Equal(["down ptt", "up ptt"], log);
    }

    [WindowsFact]
    public void InstallsAndRemovesTheHook()
    {
        using var hook = new GlobalKeyHook();
        hook.Start();
        Assert.True(hook.Running);
        hook.Dispose();
        Assert.False(hook.Running);
    }

    /// <summary>Real input through SendInput, seen by the low-level hook and passed through (the desktop session).</summary>
    [DesktopFact]
    public void SeesSendInputAndPassesItThrough()
    {
        using var hook = new GlobalKeyHook();
        var log = new ConcurrentQueue<string>();
        var raw = new ConcurrentQueue<string>();
        hook.KeyDown += r => log.Enqueue($"down {r.Slot}");
        hook.KeyUp += r => log.Enqueue($"up {r.Slot}");
        hook.RawEvent += (vk, down, ext) => raw.Enqueue($"{vk:X2} {(down ? "d" : "u")}{(ext ? "e" : "")}");
        hook.Start();
        hook.SetPlan([Ptt(VkF13, KeyModifiers.Shift), Target(1, "NumpadEnter")]);
        Assert.True(InputInjection.SendKey(KeyCodes.VkLShift, true));
        Assert.True(InputInjection.SendKey(VkF13, true));
        Assert.True(InputInjection.SendKey(VkF13, false));
        Assert.True(InputInjection.SendKey(KeyCodes.VkLShift, false));
        Assert.True(InputInjection.SendKey(VkReturn, true, extended: true));
        Assert.True(InputInjection.SendKey(VkReturn, false, extended: true));
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (log.Count < 4 && DateTime.UtcNow < deadline) Thread.Sleep(20);
        Assert.True(log.Count == 4, $"events {string.Join(", ", log)}; raw {string.Join(", ", raw)}");
        Assert.Equal(["down ptt", "up ptt", "down target-1", "up target-1"], log);
        Assert.Contains("0D de", raw);
    }
}
