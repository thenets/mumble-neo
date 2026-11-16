// A port of macos/Tests/NeoKitTests/VoiceTargetsTests.swift, and the
// "VoiceTargets" suite of LiveEngineTests.swift (VoiceTargetSync: pure, no
// engine involved).

using System.Text;
using Neo.Core;
using E = Neo.Core.VoiceTargetEditing;

namespace Neo.Core.Tests;

public class VoiceTargetEditingTests
{
    private static ValueList<VoiceTargetBinding> All30() =>
        Enumerable.Range(1, 30).Select(i => new VoiceTargetBinding(i, "")).ToValueList();

    [Fact]
    public void NextFreeIdAndKeyConflicts()
    {
        ValueList<VoiceTargetBinding> list = [new(1, "a", "F5"), new(3, "b", "KeyQ")];
        Assert.Equal(2, E.NextFreeTargetId(list));
        Assert.Null(E.NextFreeTargetId(All30()));
        Assert.Equal(1, E.KeyConflict(list, 3, "F5"));
        Assert.Null(E.KeyConflict(list, 1, "F5"));
        Assert.Null(E.KeyConflict(list, 2, ""));
    }

    [Fact]
    public void SplitsMixedEntries()
    {
        var mixed = new StoredVoiceTarget(new[] { "aa" }, 4, Group: "admin", Links: true);
        var split = E.SplitEntries([mixed]);
        Assert.Equal([new StoredVoiceTarget(new[] { "aa" }), new StoredVoiceTarget(Channel: 4, Group: "admin", Links: true)], split);
        Assert.True(E.IsPeople(split[0]) && !E.IsPeople(split[1]));
        Assert.False(E.IsPeople(new StoredVoiceTarget(CurrentChannel: true)));
    }

    [Fact]
    public void CleansEntriesAndBindings()
    {
        Assert.Null(E.CleanEntry(new StoredVoiceTarget(Fingerprints: ValueList<string>.Empty)));
        Assert.Equal(new StoredVoiceTarget(new[] { "a", "b" }), E.CleanEntry(new StoredVoiceTarget(new[] { "a", "b", "a" })));
        Assert.Equal(new StoredVoiceTarget(Channel: 3), E.CleanEntry(new StoredVoiceTarget(Channel: 3, Group: "  ")));
        Assert.Equal(new StoredVoiceTarget(CurrentChannel: true, Group: "~in"),
            E.CleanEntry(new StoredVoiceTarget(Channel: 3, CurrentChannel: true, Group: " ~in ")));
        var cleaned = E.CleanBindings([
            new VoiceTargetBinding(5, "  ", Targets: [new StoredVoiceTarget(Fingerprints: ValueList<string>.Empty)]),
            new VoiceTargetBinding(2, new string('x', 80), Targets: [new StoredVoiceTarget(Children: true)]),
        ]);
        Assert.Equal([2, 5], cleaned.Select(b => b.Id));
        Assert.True(cleaned[0].Label.Length == 64 && cleaned[0].Targets.IsEmpty);
        Assert.True(cleaned[1].Label == "Target 5" && cleaned[1].Targets.IsEmpty);
    }

    [Fact]
    public void Kinds()
    {
        Assert.Equal("people", E.Kind(new VoiceTargetBinding(1, "", Targets: [new StoredVoiceTarget(new[] { "a" })])));
        Assert.Equal("shout", E.Kind(new VoiceTargetBinding(1, "", Targets: [new StoredVoiceTarget(CurrentChannel: true)])));
        Assert.Equal("people + shout",
            E.Kind(new VoiceTargetBinding(1, "", Targets: [new StoredVoiceTarget(new[] { "a" }), new StoredVoiceTarget(Channel: 2)])));
    }

    /// <summary>web CommandBar.test whisperBinding: reuse the exact one, else the first free id.</summary>
    [Fact]
    public void BindingReusesOrAdds()
    {
        var fp = new StoredVoiceTarget(new[] { "ab" });
        ValueList<VoiceTargetBinding> list =
        [
            new(1, "both", Targets: [fp, new StoredVoiceTarget(Channel: 2)]),
            new(3, "Ann", Targets: [fp]),
        ];
        var r = E.Binding(list, fp, "Ann again");
        Assert.True(r?.Id == 3 && r?.Bindings == list);
        var n = E.Binding(list, new StoredVoiceTarget(Channel: 7), "Shout Lobby");
        Assert.Equal(2, n?.Id);
        Assert.Equal([1, 2, 3], n!.Value.Bindings.Select(b => b.Id));
        Assert.Equal("Shout Lobby", n.Value.Bindings[1].Label);
        Assert.Null(E.Binding(All30(), fp, "x"));
    }
}

public class TransmitArbiterTests
{
    private static TransmitArbiter.Output O(bool ptt, uint target) => new(ptt, target);

    [Fact]
    public void TheLastHeldTargetWinsAndTransmitsLikePTT()
    {
        var a = new TransmitArbiter();
        Assert.Equal(O(false, 0), a.OutputFor(MicMode.Vad));
        a.Press(2);
        a.Press(5);
        Assert.Equal(O(true, 5), a.OutputFor(MicMode.Vad));
        a.Release(5);
        Assert.Equal(O(true, 2), a.OutputFor(MicMode.Vad));
        a.Release(null);
        Assert.Equal(O(false, 0), a.OutputFor(MicMode.Vad));
    }

    [Fact]
    public void ALatchedTargetTakesVoiceInTheNormalMode()
    {
        var a = new TransmitArbiter { Latched = 3 };
        Assert.Equal(O(false, 3), a.OutputFor(MicMode.Vad));
        a.Press(4);
        Assert.Equal(4u, a.OutputFor(MicMode.Vad).Target);
        a.Release(4);
        Assert.Equal(O(false, 3), a.OutputFor(MicMode.Ptt));
    }

    [Fact]
    public void PushToTalkOnlyOutsideVAD()
    {
        var a = new TransmitArbiter { Ptt = true };
        Assert.False(a.OutputFor(MicMode.Vad).PttDown);
        Assert.True(a.OutputFor(MicMode.Ptt).PttDown);
        a.Press(1);
        a.Release(1);
        // Releasing a target key never cuts push to talk.
        Assert.True(a.OutputFor(MicMode.PttMute).PttDown);
        a.ReleaseAll();
        Assert.False(a.OutputFor(MicMode.Ptt).PttDown);
    }

    /// <summary>
    /// The audio diagnostics' loopback test (target 31, mic open) goes
    /// through the arbiter too: push to talk must not send voice back to the
    /// channel while it runs, a held voice-target key still wins, and
    /// releasing that key goes back to the loopback.
    /// </summary>
    [Fact]
    public void TheLoopbackTestHoldsTarget31()
    {
        var a = new TransmitArbiter { Loopback = true };
        Assert.Equal(O(true, 31), a.OutputFor(MicMode.Vad));
        a.Ptt = true;
        Assert.Equal(O(true, 31), a.OutputFor(MicMode.Ptt));
        a.Press(4);
        Assert.Equal(4u, a.OutputFor(MicMode.Ptt).Target);
        a.Release(4);
        Assert.Equal(31u, a.OutputFor(MicMode.Ptt).Target);
        a.Keep(new HashSet<uint>());
        Assert.Equal(31u, a.OutputFor(MicMode.Ptt).Target); // a bindings change leaves the loopback on
        a.Loopback = false;
        Assert.Equal(O(true, 0), a.OutputFor(MicMode.Ptt));
        a.Loopback = true;
        a.ReleaseAll();
        Assert.Equal(O(false, 0), a.OutputFor(MicMode.Vad)); // the session ended
    }

    [Fact]
    public void KeepDropsUnboundTargets()
    {
        var a = new TransmitArbiter();
        a.Press(1);
        a.Press(2);
        a.Keep(new HashSet<uint> { 1 });
        Assert.Equal([1u], a.Held);
    }
}

public class AppModelWhisperTests
{
    private static void Bind(AppModel model, ValueList<VoiceTargetBinding> b) => model.Settings.Update(s => s with { VoiceTargets = b });

    [Fact]
    public void StartAndStopWhisper()
    {
        var (model, engine, _) = ModelRig.Connected();
        Bind(model, [new VoiceTargetBinding(2, "Alice", "F5", [new StoredVoiceTarget(new[] { model.State.Users[2].Fingerprint! })])]);
        model.StartWhisper(2);
        Assert.True(engine.Transmit.Target == 2 && engine.Transmit.PttDown == true);
        Assert.Equal(2u, model.TransmitTarget);
        model.StopWhisper();
        Assert.True(engine.Transmit.Target == 0 && engine.Transmit.PttDown == false);
        // An unbound id, or out of range, does nothing.
        model.StartWhisper(9);
        model.StartWhisper(31);
        Assert.Equal(0u, engine.Transmit.Target);
    }

    [Fact]
    public void ReleasingAWhisperKeepsPushToTalk()
    {
        var (model, engine, _) = ModelRig.Connected();
        model.Settings.Update(s => s with { MicMode = MicMode.Ptt });
        Bind(model, [new VoiceTargetBinding(1, "x", Targets: [new StoredVoiceTarget(CurrentChannel: true)])]);
        model.SetPushToTalk(true);
        model.StartWhisper(1);
        model.StopWhisper(1);
        Assert.True(engine.Transmit.PttDown == true && engine.Transmit.Target == 0);
        model.SetPushToTalk(false);
        Assert.False(engine.Transmit.PttDown);
    }

    [Fact]
    public async Task WhisperToLatchesATargetForTheUser()
    {
        var (model, engine, _) = ModelRig.Connected();
        var alice = model.State.Users[2];
        var id = await model.WhisperToAsync(2);
        Assert.Equal(1u, id);
        Assert.True(model.WhisperTarget == 1 && engine.Transmit.Target == 1 && engine.Transmit.PttDown == false);
        Assert.Equal([new VoiceTargetBinding(1, alice.Name, Targets: [new StoredVoiceTarget(new[] { alice.Fingerprint! })])],
            model.Settings.Settings.VoiceTargets);
        // Defined on the server before the latch.
        Assert.Contains(new ClientCommand.VoiceTarget(1, [new VoiceTargetEntry(Sessions: new uint[] { 2 })]), engine.SentCommands);
        // Again: the same target, no new binding.
        Assert.Equal(1u, await model.WhisperToAsync(2));
        Assert.Single(model.Settings.Settings.VoiceTargets);
    }

    [Fact]
    public async Task ShoutToLatchesAChannelTarget()
    {
        var (model, engine, _) = ModelRig.Connected();
        var id = await model.ShoutToAsync(2);
        Assert.True(id == 1 && model.WhisperTarget == 1);
        Assert.Contains(new ClientCommand.VoiceTarget(1, [new VoiceTargetEntry(Channel: 2)]), engine.SentCommands);
    }

    [Fact]
    public async Task DeletingTheLatchedBindingGoesBackToTheChannel()
    {
        var (model, engine, _) = ModelRig.Connected();
        await model.ShoutToAsync(2);
        Bind(model, default);
        // The settings change is handled synchronously here (Swift waits for
        // the observation's next main-actor turn).
        Assert.True(model.WhisperTarget == 0 && engine.Transmit.Target == 0);
    }

    [Fact]
    public void ANewSessionStartsOnNormalTalk()
    {
        var (model, engine, clock) = ModelRig.Connected();
        Bind(model, [new VoiceTargetBinding(4, "x", Targets: [new StoredVoiceTarget(CurrentChannel: true)])]);
        model.WhisperTarget = 4;
        model.StartWhisper(4);
        model.Disconnect();
        clock.Advance(1000);
        Assert.Equal(0u, model.WhisperTarget);
        Assert.True(engine.Transmit.Target == 0 && engine.Transmit.PttDown == false);
    }

    [Fact]
    public void LocalVolumeWithoutAnIdentityLastsTheSession()
    {
        var (model, engine, clock) = ModelRig.Connected();
        // A classic client: no identity, so nothing to remember it by.
        const uint s = 77;
        engine.Inject(new ServerEvent.UserState(new UserDelta(s, Name: "Classic", Channel: 1, Bridged: true), 0, 50));
        Assert.Null(model.State.Users.Get(s)?.Fingerprint);
        model.SetLocal(s, volume: 0.25);
        Assert.Equal(0.25, engine.Local[s].Volume);
        Assert.Equal(0.25, model.LocalSettingsFor(s).Volume);
        Assert.True(model.LocalVolumes.IsEmpty);
        // A new session forgets it (sessions are reused).
        model.Disconnect();
        model.Join(new ConnectOptions("a:1", "Zed"));
        clock.Advance(1000);
        Assert.True(model.SessionVolumes.IsEmpty);
    }

    [Fact]
    public void FingerprintKeys()
    {
        Assert.True(AppModel.IsFingerprint(new string('a', 64)));
        Assert.False(AppModel.IsFingerprint("session:3"));
        Assert.False(AppModel.IsFingerprint("ABCDEF0123456789"));
    }

    [Fact]
    public void StoredVolumesAreCoerced()
    {
        string a = new('a', 64), b = new('b', 64), c = new('c', 64), d = new('d', 64);
        var json = $$"""
            {"{{a}}": {"volume": 7, "muted": false},
             "{{b}}": {"volume": 1, "muted": false},
             "{{c}}": {"volume": 0.5, "muted": true},
             "session:3": {"volume": 0.2},
             "{{d}}": 5}
            """;
        var v = AppModel.DecodeVolumes(Encoding.UTF8.GetBytes(json));
        Assert.Equal(2, v.Count);
        Assert.Equal(new LocalUserSettings(2, false), v[a]);
        Assert.Equal(new LocalUserSettings(0.5, true), v[c]);
    }

    [Fact]
    public void LocalVolumesPersistAcrossLaunches()
    {
        var storage = new MemoryBlobStorage();
        var clock = new ManualScheduler();
        var r1 = ModelRig.Connected(storage: storage, clock: clock);
        r1.Model.SetLocal(2, volume: 0);
        r1.Model.SetLocal(3, muted: true);
        var r2 = ModelRig.Connected(storage: storage, clock: clock);
        // Applied to the engine at sync, by fingerprint.
        Assert.Equal(0, r2.Engine.Local[2].Volume);
        Assert.Equal(true, r2.Engine.Local[3].Muted);
        Assert.Equal(0, r2.Model.LocalAdjusted(2)?.Volume);
        Assert.Null(r2.Model.LocalAdjusted(4));
    }
}

// LiveEngineTests.swift's "VoiceTargets" suite.
public class VoiceTargetSyncTests
{
    [Fact]
    public void BindingsResolveByFingerprintAndOnlyChangesAreSent()
    {
        var s = new AppState
        {
            Status = new ConnectionStatus.Connected(1),
            Session = 1,
            Channels = new Dictionary<uint, Channel> { [0] = new(0, null, "Root"), [4] = new(4, 0, "Side") },
            Users = new Dictionary<uint, User> { [1] = new(1, "Me", 4, Fingerprint: "me"), [2] = new(2, "Web", 0, Fingerprint: "fw") },
        };
        ValueList<VoiceTargetBinding> bindings =
        [
            new(1, "Web", Targets: [new StoredVoiceTarget(new[] { "fw", "absent" })]),
            new(2, "Here", Targets: [new StoredVoiceTarget(CurrentChannel: true, Links: true)]),
        ];
        var sync = new VoiceTargetSync();
        Assert.Equal(
            [
                new ClientCommand.VoiceTarget(1, [new VoiceTargetEntry(Sessions: new uint[] { 2 })]),
                new ClientCommand.VoiceTarget(2, [new VoiceTargetEntry(Channel: 4, Links: true)]),
            ],
            sync.Changes(bindings, s));
        Assert.Empty(sync.Changes(bindings, s));
        // Web reconnects with a new session: target 1 is re-sent.
        s = s with { Users = s.Users.Remove(2).SetItem(9, new User(9, "Web", 0, Fingerprint: "fw")) };
        Assert.Equal([new ClientCommand.VoiceTarget(1, [new VoiceTargetEntry(Sessions: new uint[] { 9 })])], sync.Changes(bindings, s));
        // A binding removed: its target is cleared.
        Assert.Equal([new ClientCommand.VoiceTarget(2, default)], sync.Changes([bindings[0]], s));
        sync.Reset();
        Assert.Single(sync.Changes([bindings[0]], s));
    }
}
