using Neo.Core;

namespace Neo.Core.Tests;

/// <summary>An AppModel over a FakeEngine on a manual clock (the Swift suites' make()/connected()).</summary>
internal sealed record ModelRig(AppModel Model, FakeEngine Engine, ManualScheduler Clock, MemoryBlobStorage Storage)
{
    public static ModelRig Make(FakeEngineOptions? options = null, MemoryBlobStorage? storage = null, ITrustStore? trust = null,
        ManualScheduler? clock = null)
    {
        clock ??= new ManualScheduler();
        var engine = new FakeEngine(options ?? new FakeEngineOptions { Script = false }, clock);
        storage ??= new MemoryBlobStorage();
        var model = new AppModel(engine, new SettingsStore(storage), new RecentServers(storage), storage, trust: trust, timers: clock);
        return new ModelRig(model, engine, clock, storage);
    }

    /// <summary>Joined and synced.</summary>
    public static ModelRig Connected(FakeEngineOptions? options = null, MemoryBlobStorage? storage = null, ManualScheduler? clock = null)
    {
        var r = Make(options, storage, clock: clock);
        r.Model.Join(new ConnectOptions("a:1", "Zed"));
        r.Clock.Advance(1000);
        return r;
    }

    public void Deconstruct(out AppModel model, out FakeEngine engine, out ManualScheduler clock)
    {
        model = Model;
        engine = Engine;
        clock = Clock;
    }
}
