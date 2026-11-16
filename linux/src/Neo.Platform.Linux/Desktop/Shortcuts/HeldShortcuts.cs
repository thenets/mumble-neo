// Which planned shortcuts are held: the portal's Activated/Deactivated by id
// (the registration's slot) turned into KeyDown/KeyUp of that registration,
// once per press (a second Activated while held is ignored), and a plan
// change letting go of what it no longer has, as GlobalKeyHook does. Pure;
// GlobalShortcutsPortal holds one under its lock.

using Neo.Core;

namespace Neo.Platform.Linux.Desktop;

public sealed class HeldShortcuts
{
    private GlobalKeyPlan.Registration[] _plan = [];
    private readonly Dictionary<string, GlobalKeyPlan.Registration> _active = [];

    public IReadOnlyList<GlobalKeyPlan.Registration> Plan => _plan;

    /// <summary>A new plan; returns the held registrations it no longer has (they go up).</summary>
    public List<GlobalKeyPlan.Registration> SetPlan(IReadOnlyList<GlobalKeyPlan.Registration> plan)
    {
        _plan = [.. plan];
        var released = new List<GlobalKeyPlan.Registration>();
        foreach (var (id, reg) in _active.ToList())
        {
            if (_plan.Contains(reg)) continue;
            _active.Remove(id);
            released.Add(reg);
        }
        return released;
    }

    /// <summary>Activated: the registration that goes down, or null (not planned, or already held).</summary>
    public GlobalKeyPlan.Registration? Press(string id)
    {
        if (_active.ContainsKey(id) || _plan.FirstOrDefault(r => r.Slot == id) is not { } reg) return null;
        _active[id] = reg;
        return reg;
    }

    /// <summary>Deactivated: the registration that comes up, or null (it was not held).</summary>
    public GlobalKeyPlan.Registration? Release(string id) => _active.Remove(id, out var reg) ? reg : null;
}
