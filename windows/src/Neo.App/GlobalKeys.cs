// The global keys' source for KeyRouter: Neo.Platform's WH_KEYBOARD_LL hook
// (GlobalKeyHook), started on its own thread, raising its events on the UI
// thread. The Windows counterpart of the Mac's CarbonHotkeys: unlike Carbon
// hot keys, the hook takes no key away from other apps and cannot collide
// with another app's registration, so the only failure is the hook itself
// being refused, which KeyRouter reports for every global key.

using Neo.Core;
using Neo.Platform.Input;

namespace Neo.App;

public sealed class GlobalKeys : IGlobalKeySource, IDisposable
{
    private readonly GlobalKeyHook _hook;

    private GlobalKeys(GlobalKeyHook hook)
    {
        _hook = hook;
        _hook.KeyDown += r => KeyDown?.Invoke(r);
        _hook.KeyUp += r => KeyUp?.Invoke(r);
    }

    public event Action<GlobalKeyPlan.Registration>? KeyDown;
    public event Action<GlobalKeyPlan.Registration>? KeyUp;

    /// <summary>Every key event the hook saw (vk, down, extended), on the hook thread: test mode's evidence.</summary>
    public event Action<int, bool, bool>? RawEvent
    {
        add => _hook.RawEvent += value;
        remove => _hook.RawEvent -= value;
    }

    public void SetPlan(IReadOnlyList<GlobalKeyPlan.Registration> plan) => _hook.SetPlan(plan);

    /// <summary>
    /// Install the hook and give it to the router; when Windows refuses it,
    /// the router is told why (the Shortcuts pane shows it). Call on the UI thread.
    /// </summary>
    public static GlobalKeys? Install(KeyRouter router)
    {
        var hook = new GlobalKeyHook(SynchronizationContext.Current);
        try
        {
            hook.Start();
        }
        catch (Exception e)
        {
            Log.Error("global keys: no keyboard hook", e);
            hook.Dispose();
            router.AttachGlobal(null, $"the keyboard hook was refused ({e.Message})");
            return null;
        }
        var keys = new GlobalKeys(hook);
        router.AttachGlobal(keys);
        return keys;
    }

    public void Dispose() => _hook.Dispose();
}
